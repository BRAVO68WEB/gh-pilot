import type { CommandActor } from '@pilot/plugin-sdk'

/**
 * Who may run bot commands on a repository where the app is installed.
 *
 * Allowed: organization members, repository or organization owners, and
 * repository maintainers (GitHub permission `maintain` or `admin`).
 * Opening the issue or pull request does not grant access.
 * The comment text is never an input to this decision.
 */

const GITHUB_LOGIN = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?$/

export interface CommandAccessDecision {
    allowed: boolean
    role: 'owner' | 'org-member' | 'maintainer' | 'denied'
    reason: string
}

export interface IssueCommentActorSource {
    sender?: { login?: string | null; type?: string | null } | null
    comment?: {
        author_association?: string | null
        user?: { login?: string | null; type?: string | null } | null
    } | null
}

/** Actor fields taken from an issue_comment webhook. Issue authorship is ignored. */
export function commandActorFromIssueComment(payload: IssueCommentActorSource): CommandActor {
    return {
        login: payload.sender?.login ?? undefined,
        commentUserLogin: payload.comment?.user?.login ?? undefined,
        senderType: payload.sender?.type ?? payload.comment?.user?.type ?? undefined,
        authorAssociation: payload.comment?.author_association ?? undefined,
    }
}

export function associationGrantsAccess(authorAssociation: string | null | undefined): boolean {
    const association = normalizeAssociation(authorAssociation)
    return association === 'OWNER' || association === 'MEMBER'
}

/** True when the collaborator permission API is required to recognize a maintainer. */
export function shouldLookupRepoPermission(actor: CommandActor): boolean {
    const login = normalizeLogin(actor.login)
    const commentUser = normalizeLogin(actor.commentUserLogin)
    if (!login || !GITHUB_LOGIN.test(login)) return false
    if (commentUser && commentUser !== login) return false
    if (isBot(actor.senderType)) return false
    if (associationGrantsAccess(actor.authorAssociation)) return false
    return true
}

export function authorizeBotCommand(actor: CommandActor): CommandAccessDecision {
    const login = normalizeLogin(actor.login)
    const commentUser = normalizeLogin(actor.commentUserLogin)

    if (!login) return deny('missing commenter')
    if (!GITHUB_LOGIN.test(login)) return deny('invalid commenter login')
    if (commentUser && commentUser !== login) return deny('sender does not match the comment author')
    if (isBot(actor.senderType)) return deny('bots cannot run commands')

    const association = normalizeAssociation(actor.authorAssociation)
    if (association === 'OWNER') return allow('owner', 'repository or organization owner')
    if (association === 'MEMBER') return allow('org-member', 'organization member')

    const permission = normalizePermission(actor.repoPermission)
    const roleName = normalizePermission(actor.repoRoleName)
    if (permission === 'admin' || roleName === 'admin') return allow('owner', 'repository admin')
    if (permission === 'maintain' || roleName === 'maintain') return allow('maintainer', 'repository maintainer')

    return deny('only organization members, owners, and maintainers can run this command')
}

function allow(role: Exclude<CommandAccessDecision['role'], 'denied'>, reason: string): CommandAccessDecision {
    return { allowed: true, role, reason }
}

function deny(reason: string): CommandAccessDecision {
    return { allowed: false, role: 'denied', reason }
}

function normalizeLogin(login: string | null | undefined): string {
    return (login ?? '').trim().toLowerCase()
}

function normalizeAssociation(value: string | null | undefined): string {
    return (value ?? '').trim().toUpperCase()
}

function normalizePermission(value: string | null | undefined): string {
    return (value ?? '').trim().toLowerCase()
}

function isBot(senderType: string | null | undefined): boolean {
    return (senderType ?? '').trim().toLowerCase() === 'bot'
}
