import { describe, expect, it } from 'vitest'
import {
  DEFAULT_COMPACTION_RATIO,
  isDeleteOriginError,
  isSessionActiveError,
  isUnknownSessionError,
  openFolderCommand,
  parsePresetRatio,
} from '../src/index.js'
import { isForkMigrationRequiredCode, isForkUnavailableCode } from '../src/contract.js'

describe('openFolderCommand', () => {
  it('uses Finder on macOS', () => {
    expect(openFolderCommand('darwin')).toBe('open')
  })

  it('uses Explorer on Windows', () => {
    expect(openFolderCommand('win32')).toBe('explorer')
  })

  it('uses xdg-open on Linux', () => {
    expect(openFolderCommand('linux')).toBe('xdg-open')
  })
})

describe('parsePresetRatio', () => {
  it('reads thresholdRatio from a nested group compaction-basic entry (DSH user preset layout)', () => {
    const yaml = [
      '- id: compaction',
      '  name: cordis:group',
      '  group: true',
      '  config:',
      '    - id: compaction-basic',
      "      name: '@deepseek-ai/dsh-compaction-basic'",
      '      config:',
      '        thresholdRatio: 0.65',
      '',
      '    - id: command-compact',
      "      name: '@deepseek-ai/dsh-command-compact'",
      '      config:',
      '        thresholdRatio: 0.42',
    ].join('\n')
    expect(parsePresetRatio(yaml)).toBe(0.65)
  })

  it('reads thresholdRatio from a package-name entry and tolerates comments', () => {
    const yaml = [
      "- name: '@deepseek-ai/dsh-compaction-basic'",
      '  config:',
      '    thresholdRatio: 0.75 # trigger fraction',
    ].join('\n')
    expect(parsePresetRatio(yaml)).toBe(0.75)
  })

  it('does not bleed into a sibling entry at the same or shallower indentation', () => {
    const yaml = [
      '    - id: compaction-basic',
      "      name: '@deepseek-ai/dsh-compaction-basic'",
      '    - id: other-plugin',
      '      config:',
      '        thresholdRatio: 0.33',
    ].join('\n')
    expect(parsePresetRatio(yaml)).toBeUndefined()
  })

  it('returns undefined when compaction-basic sets no thresholdRatio', () => {
    const yaml = [
      '    - id: compaction-basic',
      "      name: '@deepseek-ai/dsh-compaction-basic'",
      '    - id: command-compact',
    ].join('\n')
    expect(parsePresetRatio(yaml)).toBeUndefined()
  })
})

describe('registry error classifiers (DSH 0.4 error shapes)', () => {
  it('recognizes WorkspaceUnknownSessionError by class name', () => {
    const error = Object.assign(new Error("cannot delete session 's1'"), { name: 'WorkspaceUnknownSessionError' })
    expect(isUnknownSessionError(error)).toBe(true)
    expect(isUnknownSessionError(new Error('other'))).toBe(false)
  })

  it('recognizes active-session refusals by class name or rpcError code', () => {
    const byName = Object.assign(new Error('active'), { name: 'WorkspaceActiveSessionError' })
    const byCode = Object.assign(new Error('active'), { rpcError: { code: 'workspace/session-active' } })
    expect(isSessionActiveError(byName)).toBe(true)
    expect(isSessionActiveError(byCode)).toBe(true)
    expect(isSessionActiveError(new Error('x'))).toBe(false)
  })

  it('recognizes subagent origin delete refusal', () => {
    const origin = Object.assign(new Error('origin'), { name: 'WorkspaceSessionDeleteOriginError' })
    expect(isDeleteOriginError(origin)).toBe(true)
    expect(isDeleteOriginError(byUnknown())).toBe(false)
  })
})

function byUnknown(): Error {
  return Object.assign(new Error('missing'), { name: 'WorkspaceUnknownSessionError' })
}

describe('fork error code helpers and defaults', () => {
  it('matches both 0.3 and 0.4 fork-unavailable codes only', () => {
    expect(isForkUnavailableCode('session/fork-unavailable')).toBe(true)
    expect(isForkUnavailableCode('fork-unavailable')).toBe(true)
    expect(isForkUnavailableCode('session/not-found')).toBe(false)
  })

  it('matches the 0.4 migration-required fork code', () => {
    expect(isForkMigrationRequiredCode('session/migration-required')).toBe(true)
    expect(isForkMigrationRequiredCode('session/fork-unavailable')).toBe(false)
  })

  it('uses the DSH 0.4 default compaction ratio of 0.9', () => {
    expect(DEFAULT_COMPACTION_RATIO).toBe(0.9)
  })
})
