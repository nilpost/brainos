import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { after, test } from 'node:test'
import { readBrainFile, writeBrainFile } from './local-data'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-test-'))
const brain = path.join(dir, 'brain')
const sibling = path.join(dir, 'brain-backup')
fs.mkdirSync(path.join(brain, 'notes'), { recursive: true })
fs.mkdirSync(sibling)
fs.writeFileSync(path.join(brain, 'notes', 'a.md'), 'inside')
fs.writeFileSync(path.join(brain, '..notes.md'), 'odd name')
fs.writeFileSync(path.join(brain, 'config.json'), '{}')
fs.writeFileSync(path.join(sibling, 'secret.md'), 'outside')
fs.symlinkSync(path.join(sibling, 'secret.md'), path.join(brain, 'link.md'))
fs.symlinkSync(sibling, path.join(brain, 'linked-dir'))
fs.symlinkSync(path.join(brain, 'config.json'), path.join(brain, 'json-link.md'))
after(() => fs.rmSync(dir, { recursive: true, force: true }))

test('reads and writes Markdown inside the brain', () => {
  assert.equal(readBrainFile(brain, 'notes/a.md'), 'inside')
  assert.equal(readBrainFile(brain, '..notes.md'), 'odd name')
  writeBrainFile(brain, 'notes/a.md', 'changed')
  assert.equal(readBrainFile(brain, 'notes/a.md'), 'changed')
})

for (const target of ['../brain-backup/secret.md', path.join(sibling, 'secret.md'), 'link.md', 'linked-dir/secret.md',
  'json-link.md', 'config.json', '../../etc/passwd', '..', '.', '']) {
  test(`refuses ${JSON.stringify(target.replace(dir, '<dir>'))}`, () => {
    assert.throws(() => readBrainFile(brain, target))
    assert.throws(() => writeBrainFile(brain, target, 'overwritten'))
    assert.equal(fs.readFileSync(path.join(sibling, 'secret.md'), 'utf8'), 'outside')
    assert.equal(fs.readFileSync(path.join(brain, 'config.json'), 'utf8'), '{}')
  })
}
