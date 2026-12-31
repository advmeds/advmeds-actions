import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { parse } from 'yaml'

const execFileAsync = promisify(execFile)

const workflowPath = fileURLToPath(new URL('../.github/workflows/assign-reviewers.yml', import.meta.url))
const workflow = parse(readFileSync(workflowPath, 'utf8'))

function runBlock(id) {
  const step = workflow.jobs['assign-reviewers'].steps.find((candidate) => candidate.id === id)
  assert.ok(step?.run, `assign-reviewers.yml must have a step with id "${id}" and a run block`)
  return step.run
}

const workDir = mkdtempSync(join(tmpdir(), 'assign-reviewers-'))
const scriptPath = join(workDir, 'select.sh')
writeFileSync(scriptPath, runBlock('select'))
const sizeScriptPath = join(workDir, 'size.sh')
writeFileSync(sizeScriptPath, runBlock('size'))
after(() => rmSync(workDir, { recursive: true, force: true }))

const SHUFFLE_RUNS = 30
const TEAM = ['ann', 'bob', 'cat', 'dan', 'eve', 'fay', 'gus', 'hal']
const TOP_TIER = { lines: 501, files: 1 }

let runId = 0

async function select({ team = TEAM, probation = [], senior = [], owners = [], author = 'author', lines, files }) {
  const outputPath = join(workDir, `output-${runId++}`)
  writeFileSync(outputPath, '')

  // 與 workflow 的 `shell: bash` 相同的旗標；timeout 用來抓出湊不滿人數時的無窮迴圈
  await execFileAsync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', scriptPath], {
    timeout: 30_000,
    env: {
      ...process.env,
      TEAM_MEMBERS: JSON.stringify(team),
      PASSED_PROBATION_MEMBERS: JSON.stringify(probation),
      SENIOR_MEMBERS: JSON.stringify(senior),
      CODE_OWNERS: JSON.stringify(owners),
      PR_AUTHOR: author,
      TOTAL_LINES: String(lines),
      CHANGED_FILES: String(files),
      GITHUB_OUTPUT: outputPath,
    },
  })

  const output = readFileSync(outputPath, 'utf8').match(/^reviewers=(.*)$/m)
  assert.ok(output, 'the select step must write reviewers=<json array> to GITHUB_OUTPUT')
  return JSON.parse(output[1])
}

function selectRepeatedly(fixture, runs = SHUFFLE_RUNS) {
  return Promise.all(Array.from({ length: runs }, () => select(fixture)))
}

function assertNoDuplicates(selected) {
  assert.equal(new Set(selected).size, selected.length, `no reviewer may be selected twice, got ${selected}`)
}

test('the PR author is never selected', async () => {
  // 最高級距要 3 人、扣掉作者剛好剩 3 人：只要沒排除作者，作者每次都會入選
  const fixture = { team: ['ann', 'bob', 'cat', 'Author'], author: 'author', ...TOP_TIER }
  for (const selected of await selectRepeatedly(fixture)) {
    assert.deepEqual([...selected].sort(), ['ann', 'bob', 'cat'], 'the PR author must never be selected')
  }
})

test('a code owner is never selected and takes one of the seats', async () => {
  const fixture = { team: ['ann', 'bob', 'KentRyuu'], owners: ['kentryuu'], ...TOP_TIER }
  for (const selected of await selectRepeatedly(fixture)) {
    assert.deepEqual([...selected].sort(), ['ann', 'bob'], 'a code owner must never be selected')
  }
})

test('code owners count towards the reviewer total', async () => {
  const cases = [
    { lines: 50, files: 3, owners: ['ann'], count: 0 },
    { lines: 51, files: 3, owners: ['ann'], count: 1 },
    { ...TOP_TIER, owners: ['ann'], count: 2 },
    { lines: 50, files: 3, owners: ['ann', 'bob'], count: 0 },
    // 作者自己是 code owner 時 GitHub 不會指派他，名額要照常補滿
    { lines: 50, files: 3, owners: ['Author'], count: 1 },
    { ...TOP_TIER, owners: ['Author'], count: 3 },
  ]
  for (const { count, ...fixture } of cases) {
    for (const selected of await selectRepeatedly(fixture, 3)) {
      assert.equal(selected.length, count, `${JSON.stringify(fixture)} must select ${count} reviewer(s)`)
    }
  }
})

test('guaranteed seats take code owners into account', async () => {
  const medium = { lines: 51, files: 1, owners: ['ann'] }
  for (const selected of await selectRepeatedly({ probation: ['hal'], ...medium })) {
    assert.deepEqual(selected, ['hal'], 'the only free seat must go to a passed-probation member when the owner is not one')
  }
  const picked = (await selectRepeatedly({ probation: ['ann', 'bob'], ...medium })).flat()
  assert.ok(picked.some((login) => login !== 'bob'), 'the seat must be random when the owner already passed probation')

  for (const selected of await selectRepeatedly({ probation: ['ann'], senior: ['hal'], owners: ['ann'], ...TOP_TIER })) {
    assert.ok(selected.includes('hal'), `a total of 3 must include a senior member, got ${selected}`)
  }
})

test('reviewer count follows the tiers of changed lines and changed files', async () => {
  const tiers = [
    { lines: 0, files: 0, count: 1 },
    { lines: 50, files: 3, count: 1 },
    { lines: 51, files: 3, count: 2 },
    { lines: 50, files: 4, count: 2 },
    { lines: 500, files: 999, count: 2 },
    { lines: 501, files: 1, count: 3 },
  ]
  for (const { lines, files, count } of tiers) {
    for (const selected of await selectRepeatedly({ lines, files }, 3)) {
      assert.equal(selected.length, count, `${lines} lines / ${files} files must select ${count} reviewer(s)`)
      assertNoDuplicates(selected)
    }
  }
})

test('reviewer count is capped at the number of available reviewers', async () => {
  const fixture = { team: ['ann', 'bob', 'author'], ...TOP_TIER }
  for (const selected of await selectRepeatedly(fixture, 5)) {
    assert.deepEqual([...selected].sort(), ['ann', 'bob'], 'count must be capped at the available reviewers')
  }
})

test('count >= 2 always includes a passed-probation member when one is available', async () => {
  for (const tier of [{ lines: 51, files: 1 }, TOP_TIER]) {
    for (const selected of await selectRepeatedly({ probation: ['hal'], ...tier })) {
      assert.ok(selected.includes('hal'), `count >= 2 must include a passed-probation member, got ${selected}`)
    }
  }
})

test('count >= 3 always includes a senior member when one is available', async () => {
  for (const selected of await selectRepeatedly({ probation: ['ann'], senior: ['hal'], ...TOP_TIER })) {
    assert.ok(selected.includes('hal'), `count >= 3 must include a senior member, got ${selected}`)
  }
})

test('guaranteed seats fall back to the shuffle when nobody qualifies', async () => {
  // 唯一符合資格的人是作者，名額仍要湊滿
  const fixture = { team: [...TEAM, 'author'], probation: ['author'], senior: ['author'], ...TOP_TIER }
  for (const selected of await selectRepeatedly(fixture, 5)) {
    assert.equal(selected.length, 3, 'seats must still be filled when no qualified member is available')
    assert.ok(!selected.includes('author'), 'the PR author must never be selected')
  }
})

test('no reviewer is selected twice', async () => {
  // 同一人同時是通過試用期與資深成員，兩個保障名額不能重複算到他
  const fixture = { team: ['ann', 'bob', 'cat'], probation: ['ann'], senior: ['ann', 'bob'], ...TOP_TIER }
  for (const selected of await selectRepeatedly(fixture)) {
    assertNoDuplicates(selected)
    assert.deepEqual([...selected].sort(), ['ann', 'bob', 'cat'], 'all three seats must be filled with distinct reviewers')
  }
})

test('zero available reviewers produces an empty selection without hanging', async () => {
  for (const team of [[], ['author'], ['author', 'owner']]) {
    const selected = await select({ team, owners: ['owner'], ...TOP_TIER })
    assert.deepEqual(selected, [], `team ${JSON.stringify(team)} must produce an empty selection`)
  }
})

async function measure(files, excludePaths = '', baseRef = 'main') {
  const repo = mkdtempSync(join(workDir, 'repo-'))
  const git = (...args) => execFileAsync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'core.autocrlf=false', ...args], { cwd: repo })
  await git('init', '-q')
  await git('commit', '-q', '--allow-empty', '-m', 'base')
  await git('update-ref', 'refs/remotes/origin/main', 'HEAD')
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true })
    writeFileSync(join(repo, path), content)
  }
  await git('add', '-A', '-f')
  await git('commit', '-q', '-m', 'change')

  const outputPath = join(workDir, `output-${runId++}`)
  writeFileSync(outputPath, '')
  await execFileAsync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', sizeScriptPath], {
    cwd: repo,
    timeout: 30_000,
    env: { ...process.env, BASE_REF: baseRef, EXCLUDE_PATHS: excludePaths, GITHUB_OUTPUT: outputPath },
  })
  const output = readFileSync(outputPath, 'utf8')
  return { lines: Number(output.match(/^total-lines=(\d+)$/m)?.[1]), files: Number(output.match(/^changed-files=(\d+)$/m)?.[1]) }
}

const SOURCE = { 'src/a.ts': '1\n2\n', 'src/b.ts': '1\n' }

test('generated files count towards neither lines nor files, at the root or nested', async () => {
  const generated = [
    'pnpm-lock.yaml', 'package-lock.json', 'yarn.lock', 'CHANGELOG.md', '.release-please-manifest.json',
    'swaggerTypescriptApi/api.ts', 'mCoreUI/index.js', 'aiDocloop/openai.js',
  ].flatMap((path) => [path, `packages/app/${path}`])
  const files = { ...SOURCE, ...Object.fromEntries(generated.map((path) => [path, 'x\n'])) }
  assert.deepEqual(await measure(files), { lines: 3, files: 2 })
})

test('exclude-paths is added to the built-in list and also applies to the file count', async () => {
  const files = { ...SOURCE, 'pnpm-lock.yaml': 'x\n', 'app/public/model.json': 'x\n', 'docs/a.md': 'x\n' }
  assert.deepEqual(await measure(files), { lines: 5, files: 4 })
  assert.deepEqual(await measure(files, '  */public/**\r\n\ndocs/**\n'), { lines: 3, files: 2 })
})

test('binary files count as a file with zero lines', async () => {
  assert.deepEqual(await measure({ ...SOURCE, 'logo.png': Buffer.from([0, 1, 2, 0]) }), { lines: 3, files: 3 })
})

test('a change with only generated files measures as empty', async () => {
  assert.deepEqual(await measure({ 'pnpm-lock.yaml': 'x\n' }), { lines: 0, files: 0 })
})

test('a failing git diff fails the step instead of measuring as empty', async () => {
  await assert.rejects(measure(SOURCE, '', 'no-such-branch'))
})
