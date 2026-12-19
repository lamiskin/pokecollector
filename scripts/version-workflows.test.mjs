import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
const root = resolve(import.meta.dirname, '..')

test('the version workflow checks all pushes and PR updates without path filters', () => {
  const source = readFileSync(resolve(root, '.github/workflows/version-check.yml'), 'utf8')
  assert.doesNotMatch(source, /^\s+paths(?:-ignore)?:/m)
  assert.match(source, /^  push:/m)
  assert.match(source, /^  pull_request:/m)
  assert.match(source, /--base/)
  assert.match(source, /--check-tags/)
  assert.match(source, /--allow-unchanged/)
  assert.match(source, /--skip-upstream-tag-check/)
  assert.match(source, /fork\/main\|main\|dev\|sync\/\*\|personal\/\*\|release\/\*/)
})

test('the write workflow runs trusted main and uses a dedicated token for fresh CI', () => {
  const source = readFileSync(resolve(root, '.github/workflows/weblate-version.yml'), 'utf8')
  assert.match(source, /workflow_run:/)
  assert.match(source, /workflows: \[Version Consistency\]/)
  assert.match(source, /branches: \[weblate-translations\]/)
  assert.match(source, /types: \[requested, completed\]/)
  assert.match(source, /workflow_run.head_repository.full_name == github.repository/)
  assert.doesNotMatch(source, /pull_request_target|download-artifact|workflow_run.head_sha/)
  assert.match(source, /refs\/heads\/main/)
  assert.match(source, /secrets\.WEBLATE_VERSION_TOKEN/)
  assert.match(source, /cancel-in-progress: false/)
  assert.doesNotMatch(source, /pull_request\.head\.sha|persist-credentials: true|contents: write/)
})
