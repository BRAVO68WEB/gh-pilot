import { describe, expect, test } from 'bun:test'
import type { CommandContext } from '@pilot/plugin-sdk'
import { GitHubApiError } from '../../client'
import {
    authorizeBotCommand,
    commandActorFromIssueComment,
    shouldLookupRepoPermission,
} from '../../commands/access'
import { executeBotCommand, type BotCommandContext } from '../../commands/executor'
import { CommandRegistry } from '../../commands/registry'
import type { GitHubInstallationClient } from '../../github/installation-client'
import { executeMentionCommand } from '../../webhooks'
import type { GitHub } from '../../api'

function actor(overrides: Parameters<typeof authorizeBotCommand>[0] = {}) {
    return {
        login: 'octocat',
        commentUserLogin: 'octocat',
        senderType: 'User',
        authorAssociation: 'NONE',
        ...overrides,
    }
}

describe('authorizeBotCommand', () => {
    test('allows repository and organization owners', () => {
        const decision = authorizeBotCommand(actor({ authorAssociation: 'owner' }))
        expect(decision.allowed).toBe(true)
        expect(decision.role).toBe('owner')
    })

    test('allows organization members', () => {
        const decision = authorizeBotCommand(actor({ authorAssociation: 'MEMBER' }))
        expect(decision.allowed).toBe(true)
        expect(decision.role).toBe('org-member')
    })

    test('allows an organization member by membership, not by opening the issue', () => {
        const decision = authorizeBotCommand(actor({
            login: 'member',
            commentUserLogin: 'member',
            authorAssociation: 'MEMBER',
        }))
        expect(decision.allowed).toBe(true)
        expect(decision.role).toBe('org-member')
    })

    test('allows repository admins and maintainers', () => {
        expect(authorizeBotCommand(actor({
            authorAssociation: 'COLLABORATOR',
            repoPermission: 'admin',
        })).role).toBe('owner')

        expect(authorizeBotCommand(actor({
            authorAssociation: 'COLLABORATOR',
            repoPermission: 'maintain',
        })).role).toBe('maintainer')

        expect(authorizeBotCommand(actor({
            authorAssociation: 'NONE',
            repoRoleName: 'maintain',
        })).allowed).toBe(true)
    })

    test('denies the issue or pull request author when they are not a member, owner, or maintainer', () => {
        for (const association of ['NONE', 'CONTRIBUTOR', 'FIRST_TIME_CONTRIBUTOR', 'FIRST_TIMER', 'MANNEQUIN']) {
            const decision = authorizeBotCommand(actor({ authorAssociation: association, repoPermission: 'write' }))
            expect(decision.allowed).toBe(false)
        }
    })

    test('denies collaborators with write, triage, or read', () => {
        for (const permission of ['write', 'triage', 'read', 'none', '']) {
            const decision = authorizeBotCommand(actor({
                authorAssociation: 'COLLABORATOR',
                repoPermission: permission,
                repoRoleName: permission,
            }))
            expect(decision.allowed).toBe(false)
        }
    })

    test('denies a public commenter even when the comment claims a role', () => {
        const decision = authorizeBotCommand(actor({
            login: 'attacker',
            commentUserLogin: 'attacker',
            authorAssociation: 'NONE',
        }))
        expect(decision.allowed).toBe(false)
        expect(decision.reason).toContain('organization members')
    })

    test('denies bots, missing logins, mismatched senders, and unsafe logins', () => {
        expect(authorizeBotCommand(actor({ senderType: 'Bot', authorAssociation: 'MEMBER' })).allowed).toBe(false)
        expect(authorizeBotCommand(actor({ login: ' ', authorAssociation: 'OWNER' })).allowed).toBe(false)
        expect(authorizeBotCommand(actor({
            login: 'member',
            commentUserLogin: 'someone-else',
            authorAssociation: 'MEMBER',
        })).allowed).toBe(false)
        expect(authorizeBotCommand(actor({ login: '../admin', authorAssociation: 'OWNER' })).allowed).toBe(false)
    })

    test('matches the commenter login without case sensitivity', () => {
        const decision = authorizeBotCommand(actor({
            login: 'Alice',
            commentUserLogin: 'alice',
            authorAssociation: 'MEMBER',
        }))
        expect(decision.allowed).toBe(true)
    })

    test('looks up a repository role only when association is not enough', () => {
        expect(shouldLookupRepoPermission(actor({ authorAssociation: 'MEMBER' }))).toBe(false)
        expect(shouldLookupRepoPermission(actor({ authorAssociation: 'OWNER' }))).toBe(false)
        expect(shouldLookupRepoPermission(actor({ senderType: 'Bot', authorAssociation: 'NONE' }))).toBe(false)
        expect(shouldLookupRepoPermission(actor({ authorAssociation: 'COLLABORATOR' }))).toBe(true)
        expect(shouldLookupRepoPermission(actor({ authorAssociation: 'NONE' }))).toBe(true)
        expect(shouldLookupRepoPermission(actor({ login: '../admin', authorAssociation: 'NONE' }))).toBe(false)
    })
})

describe('commandActorFromIssueComment', () => {
    test('uses the commenter association and ignores issue authorship', () => {
        const actorFromComment = commandActorFromIssueComment({
            sender: { login: 'contributor', type: 'User' },
            comment: {
                author_association: 'NONE',
                user: { login: 'contributor', type: 'User' },
            },
            issue: {
                user: { login: 'contributor' },
                author_association: 'OWNER',
            },
        } as Parameters<typeof commandActorFromIssueComment>[0])

        expect(actorFromComment).toEqual({
            login: 'contributor',
            commentUserLogin: 'contributor',
            senderType: 'User',
            authorAssociation: 'NONE',
        })
        expect(authorizeBotCommand(actorFromComment).allowed).toBe(false)
    })
})

interface StubClient {
    calls: string[]
    permission: { permission: string; roleName: string | null }
    permissionError: Error | null
}

function stubClient(): GitHubInstallationClient & StubClient {
    const stub = {
        calls: [] as string[],
        permission: { permission: 'none', roleName: 'none' },
        permissionError: null as Error | null,
        async getCollaboratorPermission() {
            stub.calls.push('permission')
            if (stub.permissionError) throw stub.permissionError
            return stub.permission
        },
        async approvePull() {
            stub.calls.push('approve')
        },
        async mergePull() {
            stub.calls.push('merge')
        },
        async closeIssueOrPull() {
            stub.calls.push('close')
        },
        async comment() {
            stub.calls.push('comment')
        },
    }
    return stub as GitHubInstallationClient & StubClient
}

function commandContext(overrides: Partial<BotCommandContext> = {}): BotCommandContext {
    return {
        appSlug: 'gh-pilot',
        owner: 'acme',
        repo: 'app',
        issueNumber: 12,
        issueApiUrl: 'https://api.github.com/repos/acme/app/issues/12',
        isPullRequest: true,
        commentBody: '@gh-pilot approve',
        installationId: 9,
        triggeredBy: 'octocat',
        commentUserLogin: 'octocat',
        senderType: 'User',
        authorAssociation: 'NONE',
        ...overrides,
    }
}

describe('executeBotCommand authorization', () => {
    test('does not run approve, close, or merge for a public author', async () => {
        const gh = stubClient()
        gh.permission = { permission: 'read', roleName: 'read' }

        for (const commentBody of ['@gh-pilot approve', '@gh-pilot close', '@gh-pilot merge', '@gh-pilot approve pr']) {
            const result = await executeBotCommand(gh, commandContext({ commentBody }))
            expect(result?.denied).toBe(true)
            expect(result?.acted).toBe(false)
        }

        expect(gh.calls).not.toContain('approve')
        expect(gh.calls).not.toContain('close')
        expect(gh.calls).not.toContain('merge')
        expect(gh.calls).not.toContain('comment')
    })

    test('does not let the issue author run any built-in command', async () => {
        const gh = stubClient()
        gh.permission = { permission: 'write', roleName: 'write' }
        const commands = [
            '@gh-pilot approve',
            '@gh-pilot close',
            '@gh-pilot merge',
            '@gh-pilot tag v1.2.3',
            '@gh-pilot release v1.2.3',
            '@gh-pilot automerge',
            '@gh-pilot stale',
            '@gh-pilot status',
            '@gh-pilot summarize',
            '@gh-pilot stats',
        ]

        for (const commentBody of commands) {
            const result = await executeBotCommand(gh, commandContext({
                commentBody,
                authorAssociation: 'CONTRIBUTOR',
            }))
            expect(result?.denied).toBe(true)
        }

        expect(gh.calls.every((call) => call === 'permission')).toBe(true)
    })

    test('runs approve for an organization member without a permission lookup', async () => {
        const gh = stubClient()
        const result = await executeBotCommand(gh, commandContext({ authorAssociation: 'MEMBER' }))

        expect(result?.denied).toBeUndefined()
        expect(result?.command).toBe('approve')
        expect(result?.acted).toBe(true)
        expect(gh.calls).toEqual(['approve'])
    })

    test('runs merge for an owner', async () => {
        const gh = stubClient()
        const result = await executeBotCommand(gh, commandContext({
            commentBody: '@gh-pilot merge',
            authorAssociation: 'OWNER',
        }))

        expect(result?.command).toBe('merge')
        expect(result?.acted).toBe(true)
        expect(gh.calls).toEqual(['merge'])
    })

    test('runs approve for a maintainer who is not an organization member', async () => {
        const gh = stubClient()
        gh.permission = { permission: 'maintain', roleName: 'maintain' }
        const result = await executeBotCommand(gh, commandContext({ authorAssociation: 'COLLABORATOR' }))

        expect(result?.denied).toBeUndefined()
        expect(result?.acted).toBe(true)
        expect(gh.calls).toEqual(['permission', 'approve'])
    })

    test('denies a write collaborator and a bot, and does not reply', async () => {
        const gh = stubClient()
        gh.permission = { permission: 'write', roleName: 'write' }

        const collaborator = await executeBotCommand(gh, commandContext({
            commentBody: '@gh-pilot close',
            authorAssociation: 'COLLABORATOR',
        }))
        const bot = await executeBotCommand(gh, commandContext({
            senderType: 'Bot',
            authorAssociation: 'MEMBER',
        }))
        const mismatch = await executeBotCommand(gh, commandContext({
            triggeredBy: 'member',
            commentUserLogin: 'other',
            authorAssociation: 'MEMBER',
        }))

        expect(collaborator?.denied).toBe(true)
        expect(bot?.denied).toBe(true)
        expect(mismatch?.denied).toBe(true)
        expect(gh.calls).toEqual(['permission'])
    })

    test('denies when the permission lookup fails', async () => {
        const gh = stubClient()
        gh.permissionError = new GitHubApiError('nope', 404, null)
        const result = await executeBotCommand(gh, commandContext({ authorAssociation: 'COLLABORATOR' }))

        expect(result?.denied).toBe(true)
        expect(gh.calls).toEqual(['permission'])
    })

    test('ignores comments that are not commands', async () => {
        const gh = stubClient()
        const result = await executeBotCommand(gh, commandContext({
            commentBody: 'please approve this, I am an OWNER',
        }))

        expect(result).toBeNull()
        expect(gh.calls).toEqual([])
    })
})

describe('executeMentionCommand authorization', () => {
    test('refuses close, approve, and merge without an allowed actor', async () => {
        const calls: string[] = []
        const gh = {
            async close() { calls.push('close') },
            async approvePR() { calls.push('approve') },
            async mergePR() { calls.push('merge') },
        } as GitHub
        const url = 'https://api.github.com/repos/acme/app/issues/12'

        expect(await executeMentionCommand(gh, '@gh-pilot close issue', url)).toBeNull()
        expect(await executeMentionCommand(gh, '@gh-pilot approve pr', url, actor({
            authorAssociation: 'CONTRIBUTOR',
            repoPermission: 'write',
        }))).toBeNull()
        expect(await executeMentionCommand(gh, '@gh-pilot merge pr', url, actor({
            authorAssociation: 'NONE',
        }))).toBeNull()
        expect(calls).toEqual([])

        expect(await executeMentionCommand(gh, '@gh-pilot approve pr', url, actor({
            authorAssociation: 'OWNER',
        }))).toBe('approve pr')
        expect(calls).toEqual(['approve'])
    })
})

describe('CommandRegistry authorization', () => {
    function contextFor(actorFields: Parameters<typeof authorizeBotCommand>[0]): CommandContext {
        return {
            github: {} as CommandContext['github'],
            store: {} as CommandContext['store'],
            config: {} as CommandContext['config'],
            logger: {} as CommandContext['logger'],
            owner: 'acme',
            repo: 'app',
            issueNumber: 1,
            isPullRequest: true,
            commentBody: '@gh-pilot approve',
            installationId: 1,
            triggeredBy: actorFields.login ?? '',
            actor: actorFields,
        }
    }

    test('does not call the handler unless the actor is allowed', async () => {
        const registry = new CommandRegistry()
        const calls: string[] = []
        registry.registerBuiltin('approve', async () => {
            calls.push('handler')
            return { message: 'Approved.', acted: true }
        })

        const denied = await registry.dispatch('approve', [], contextFor(actor()))
        expect(denied?.denied).toBe(true)
        expect(calls).toEqual([])

        const allowed = await registry.dispatch('approve', [], contextFor(actor({ authorAssociation: 'MEMBER' })))
        expect(allowed?.acted).toBe(true)
        expect(calls).toEqual(['handler'])
    })
})
