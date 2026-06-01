# Docmost API Reference (free / MIT version, `main` branch)

This document maps every HTTP endpoint and every WebSocket event the docmost server exposes in the open-source (non-EE) build. All file paths are repo-relative under `https://github.com/docmost/docmost/blob/main/`. The EE submodule under `apps/server/src/ee` is a separate private repo and not covered here — EE-only routes (SSO providers, MFA, Stripe billing, SCIM/LDAP, AI chat, MCP, Typesense search) live there and are dynamically wired through `try { require('./ee/...') }` blocks.

## Global Conventions

- **Bootstrap**: `apps/server/src/main.ts`. Fastify adapter, `trustProxy: true`, raw body enabled, cookies enabled.
- **Global prefix**: `app.setGlobalPrefix('api', { exclude: ['robots.txt', 'share/:shareId/p/:pageSlug', 'mcp'] })`. So a controller `@Controller('pages')` with `@Post('info')` is reachable at `POST /api/pages/info`. The three exclusions are served at the root: `GET /robots.txt`, `GET /share/:shareId/p/:pageSlug`, and `/mcp` (EE-only — no implementation in MIT build).
- **Validation**: `ValidationPipe({ whitelist: true, stopAtFirstError: true, transform: true })` — extra fields are stripped, validation runs against the DTO class-validator decorators below.
- **Auth model**: stateful session cookie `authToken` (httpOnly, `sameSite: 'lax'`, set via `res.setCookie` in `AuthController.setAuthCookie`). Most routes are protected by `JwtAuthGuard` (`apps/server/src/common/guards/jwt-auth.guard.ts`) which extends Passport `AuthGuard('jwt')` and respects the `@Public()` decorator (`apps/server/src/common/decorators/public.decorator.ts`, key `isPublic`). On every authenticated request, if running in cloud mode, the guard also writes a `joinedWorkspaces` cookie tracking the user's joined workspace IDs.
- **Workspace resolution**: A Fastify `preHandler` hook in `main.ts` requires every `/api/*` request to have a resolved `workspaceId` on the raw request (set upstream by `DomainMiddleware`), except for the following paths:
  - `/api/auth/setup`
  - `/api/health`
  - `/api/billing/stripe/webhook` (EE)
  - `/api/workspace/check-hostname`
  - `/api/sso/google` (EE)
  - `/api/workspace/create` (EE / cloud only)
  - `/api/workspace/joined` (EE / cloud only)
  - `/api/workspace/find-by-email` (EE / cloud only)
  If `workspaceId` is missing on any other route, a `NotFoundException('Workspace not found')` is thrown.
- **HTTP method**: Almost every "action" route uses `@Post` with `@HttpCode(HttpStatus.OK)` (returning 200 instead of 201). Genuine `@Get` only appears on streaming/static endpoints (file downloads, health, robots, SEO HTML, collab stats).
- **Response interceptor**: `TransformHttpResponseInterceptor` wraps successful payloads (omitted with `@SkipTransform()` for binary/static responses).
- **Throttler**: Auth controller is protected by `ThrottlerGuard` with `AUTH_THROTTLER` and `AI_CHAT_THROTTLER` slot names. `login/forgot-password/password-reset/verify-token/setup` are throttled; `change-password/collab-token/logout` skip the `AUTH_THROTTLER`.
- **CASL abilities**: Two factories — `WorkspaceAbilityFactory` and `SpaceAbilityFactory` — gate write/read with `WorkspaceCaslAction` / `SpaceCaslAction` over `WorkspaceCaslSubject` / `SpaceCaslSubject`. Failure throws `ForbiddenException`.
- **Decorators referenced below**:
  - `@AuthUser()` injects the authenticated `User`
  - `@AuthWorkspace()` injects the resolved `Workspace`
  - `@Public()` opts a route out of `JwtAuthGuard`
- **Pagination**: many list routes accept `PaginationOptions` in the body — fields `{ page?: number, limit?: number, query?: string, cursor?: string, beforeCursor?: string }` per `apps/server/src/database/pagination/pagination-options.ts`. Responses come as either `{ items, meta: { ... } }` or `{ items, nextCursor, prevCursor, ... }` (cursor pagination).
- **Permission enums** (`apps/server/src/common/helpers/types/permission.ts`):
  - `UserRole`: `owner`, `admin`, `member`
  - `SpaceRole`: `admin`, `writer`, `reader`
  - `SpaceVisibility`: `open`, `private`
  - `PageAccessLevel`: `restricted`
  - `PagePermissionRole`: `reader`, `writer`

---

## Auth — `apps/server/src/core/auth/auth.controller.ts`

Controller class: `AuthController`. Mount: `@Controller('auth')`. Guards: `ThrottlerGuard` class-wide.

### `POST /api/auth/login`
- **Public** (no `JwtAuthGuard`). Body: `LoginDto` (`apps/server/src/core/auth/dto/login.dto.ts`).
  ```
  email:    string  required IsEmail IsNotEmpty
  password: string  required IsString IsNotEmpty
  ```
- Calls `authService.login(loginInput, workspace.id)`. Sets `authToken` cookie on success.
- Special: dynamically attempts `require('./../../ee/mfa/services/mfa.service')`. If EE MFA is bundled, may return one of `{ userHasMfa, requiresMfaSetup, isMfaEnforced }` (challenge) or `{ authToken }` shape without cookie if MFA flow is needed. In the MIT build the module load throws and the path skips, falling straight through to `authService.login`.
- `validateSsoEnforcement(workspace)` runs first — throws if workspace `enforceSso` is on.

### `POST /api/auth/setup`
- **Public**, but additionally guarded by `SetupGuard` (`apps/server/src/core/auth/guards/setup.guard.ts`) — only allowed when no workspace exists yet. Body: `CreateAdminUserDto` (`apps/server/src/core/auth/dto/create-admin-user.dto.ts`), which extends `CreateUserDto`:
  ```
  CreateUserDto:
    name?:    string  optional IsString MinLength(1) MaxLength(50) NoUrls @Transform(trim)
    email:    string  required IsEmail IsNotEmpty
    password: string  required IsString MinLength(8) MaxLength(70) IsNotEmpty

  CreateAdminUserDto adds/overrides:
    name:          string  required IsString MinLength(1) MaxLength(50) NoUrls IsNotEmpty @Transform(trim)
    workspaceName: string  optional IsString MinLength(1) MaxLength(50) @Transform(trim)
    hostname?:     string  optional IsString MinLength(4) MaxLength(50) @Transform(trim)
  ```
- Returns the newly created `workspace`; sets `authToken` cookie.

### `POST /api/auth/change-password`
- Guards: `JwtAuthGuard` (`AUTH_THROTTLER` skipped). Body: `ChangePasswordDto` (`apps/server/src/core/auth/dto/change-password.dto.ts`).
  ```
  oldPassword: string  required IsString MinLength(8) IsNotEmpty
  newPassword: string  required IsString MinLength(8) IsNotEmpty
  ```
- Calls `authService.changePassword(dto, user.id, workspace.id, currentSessionId)`. Returns `void` on success.

### `POST /api/auth/forgot-password`
- **Public**. Body: `ForgotPasswordDto` (`apps/server/src/core/auth/dto/forgot-password.dto.ts`).
  ```
  email: string  required IsEmail IsNotEmpty
  ```
- Returns `void` on success. Validates `enforceSso` first.

### `POST /api/auth/password-reset`
- **Public**. Body: `PasswordResetDto` (`apps/server/src/core/auth/dto/password-reset.dto.ts`).
  ```
  token:       string  IsString
  newPassword: string  IsString MinLength(8)
  ```
- Response: `{ requiresLogin: true }` if MFA is required, otherwise `{ requiresLogin: false }` and `authToken` cookie is set.

### `POST /api/auth/verify-token`
- **Public**. Body: `VerifyUserTokenDto` (`apps/server/src/core/auth/dto/verify-user-token.dto.ts`).
  ```
  token: string  IsString
  type:  string  IsString
  ```
- Verifies a user-token (e.g. invitation / password reset). Service returns shape varies (`void` or token metadata).

### `POST /api/auth/collab-token`
- Guards: `JwtAuthGuard` (`AUTH_THROTTLER` skipped). No body.
- Returns `{ token: string }` — a JWT (`JwtType.COLLAB`) used by the Hocuspocus websocket handshake.

### `POST /api/auth/logout`
- Guards: `JwtAuthGuard`. No body. Revokes the current session, clears the `authToken` cookie, emits `AuditEvent.USER_LOGOUT`. Returns `void`.

---

## Users — `apps/server/src/core/user/user.controller.ts`

Controller class: `UserController`. Mount: `@Controller('users')`. Guards: `JwtAuthGuard`.

### `POST /api/users/me`
- No body. Returns `{ user: User, workspace: Workspace & { memberCount } }`. `licenseKey` is stripped from the workspace object.

### `POST /api/users/update`
- Body: `UpdateUserDto` (`apps/server/src/core/user/dto/update-user.dto.ts`) — `PartialType(OmitType(CreateUserDto, ['password']))` plus:
  ```
  name?:                              string  (inherited, MinLength 1, MaxLength 50, NoUrls)
  email?:                             string  (inherited, IsEmail)
  fullPageWidth?:                     boolean IsOptional IsBoolean
  pageEditMode?:                      string  IsOptional IsString IsIn(['read','edit'])
  editorToolbar?:                     boolean IsOptional IsBoolean
  locale?:                            string  IsOptional IsString
  confirmPassword?:                   string  IsOptional IsString MinLength(8) MaxLength(70)
  notificationPageUpdates?:           boolean IsOptional IsBoolean
  notificationPageUserMention?:       boolean IsOptional IsBoolean
  notificationCommentUserMention?:    boolean IsOptional IsBoolean
  notificationCommentCreated?:        boolean IsOptional IsBoolean
  notificationCommentResolved?:       boolean IsOptional IsBoolean
  ```
- Returns the updated user.

---

## Workspace — `apps/server/src/core/workspace/controllers/workspace.controller.ts`

Controller class: `WorkspaceController`. Mount: `@Controller('workspace')`. Class-wide `JwtAuthGuard`; individual routes can be `@Public()`.

### `POST /api/workspace/public` *(public)*
- No body. Returns public workspace data for `req.raw.workspaceId` via `workspaceService.getWorkspacePublicData`.

### `POST /api/workspace/info`
- No body. Returns the authenticated workspace metadata.

### `POST /api/workspace/entitlements`
- No body. Returns `{ cloud: boolean, tier, features }` via the `LicenseCheckService`.

### `POST /api/workspace/update`
- Guard: requires `WorkspaceCaslAction.Manage` on `Settings`. Body: `UpdateWorkspaceDto` extends `PartialType(CreateWorkspaceDto)` (`apps/server/src/core/workspace/dto/update-workspace.dto.ts`):
  ```
  CreateWorkspaceDto:
    name:        string  required IsString MinLength(1) MaxLength(64) @Transform(trim)
    hostname?:   string  optional IsString IsAlphanumeric MinLength(4) MaxLength(30) @Transform(trim.toLowerCase)
    description?:string  optional IsString

  UpdateWorkspaceDto adds:
    emailDomains?:          string[] IsOptional IsArray
    enforceSso?:            boolean IsOptional IsBoolean
    enforceMfa?:            boolean IsOptional IsBoolean
    restrictApiToAdmins?:   boolean IsOptional IsBoolean
    aiSearch?:              boolean IsOptional IsBoolean
    generativeAi?:          boolean IsOptional IsBoolean
    disablePublicSharing?:  boolean IsOptional IsBoolean
    mcpEnabled?:            boolean IsOptional IsBoolean
    isScimEnabled?:         boolean IsOptional IsBoolean
    aiChat?:                boolean IsOptional IsBoolean
    trashRetentionDays?:    number  IsOptional IsInt Min(1)
    allowMemberTemplates?:  boolean IsOptional IsBoolean
  ```
- If `hostname` changed, clears the `authToken` cookie so the user is forced to log in on the new hostname.

### `POST /api/workspace/members`
- Guard: `WorkspaceCaslAction.Read` on `Member`. Body: `PaginationOptions`. Returns paginated workspace users via `workspaceService.getWorkspaceUsers`.

### `POST /api/workspace/members/deactivate`
- Guard: `WorkspaceCaslAction.Manage` on `Member`. Body: `RemoveWorkspaceUserDto` (`apps/server/src/core/workspace/dto/remove-workspace-user.dto.ts`):
  ```
  userId: string  required IsUUID IsNotEmpty
  ```
- Returns `void`.

### `POST /api/workspace/members/activate`
- Same DTO as above. Re-activates a deactivated user. Returns `void`.

### `POST /api/workspace/members/delete`
- Same DTO. Permanently deletes the workspace user. Returns `void`.

### `POST /api/workspace/members/change-role`
- Guard: `WorkspaceCaslAction.Manage` on `Member`. Body: `UpdateWorkspaceUserRoleDto` (`apps/server/src/core/workspace/dto/update-workspace-user-role.dto.ts`):
  ```
  userId: string  required IsUUID IsNotEmpty
  role:   string  required IsEnum(UserRole)  // 'owner' | 'admin' | 'member'
  ```

### `POST /api/workspace/invites`
- Guard: `WorkspaceCaslAction.Read` on `Member`. Body: `PaginationOptions`. Returns paginated invitations.

### `POST /api/workspace/invites/info` *(public)*
- Body: `InvitationIdDto` (`apps/server/src/core/workspace/dto/invitation.dto.ts`):
  ```
  invitationId: string  required IsUUID
  ```
- Returns the invitation record. Public so unauthenticated invite acceptance can resolve the invite first.

### `POST /api/workspace/invites/create`
- Guard: `WorkspaceCaslAction.Manage` on `Member`. Body: `InviteUserDto`:
  ```
  emails:   string[]  IsArray ArrayMinSize(1) ArrayMaxSize(50) IsEmail({each:true})
  groupIds: string[]  IsOptional IsArray ArrayMinSize(0) ArrayMaxSize(25) IsUUID('all', {each:true})
  role:     string    IsEnum(UserRole)
  ```

### `POST /api/workspace/invites/resend`
- Guard: `WorkspaceCaslAction.Manage` on `Member`. Body: `RevokeInviteDto extends InvitationIdDto` (just `invitationId: UUID`).

### `POST /api/workspace/invites/revoke`
- Same DTO as resend. Permanently deletes the invitation.

### `POST /api/workspace/invites/accept` *(public)*
- Body: `AcceptInviteDto extends InvitationIdDto`:
  ```
  invitationId: string  IsUUID
  name:         string  IsString MinLength(2) MaxLength(60) NoUrls
  password:     string  IsString MinLength(8)
  token:        string  IsString IsNotEmpty
  ```
- Response: `{ requiresLogin: true }` if MFA required, otherwise `{ requiresLogin: false }` + sets `authToken` cookie.

### `POST /api/workspace/check-hostname` *(public, excluded from workspaceId middleware)*
- Body: `CheckHostnameDto` (`apps/server/src/core/workspace/dto/check-hostname.dto.ts`):
  ```
  hostname: string  required MinLength(1) @Transform(trim)
  ```

### `POST /api/workspace/invites/link`
- Guard: `WorkspaceCaslAction.Manage` on `Member`; throws `ForbiddenException` if running in cloud mode. Body: `InvitationIdDto`. Returns `{ inviteLink: string }`.

---

## Groups — `apps/server/src/core/group/group.controller.ts`

Controller class: `GroupController`. Mount: `@Controller('groups')`. Guards: `JwtAuthGuard`.

All routes require `WorkspaceCaslAction.Read|Manage` on `Group`.

### `POST /api/groups` *(read)*
- Body: `PaginationOptions`. Returns paginated workspace groups.

### `POST /api/groups/info` *(read)*
- Body: `GroupIdDto` (`apps/server/src/core/group/dto/group-id.dto.ts`):
  ```
  groupId: string  required IsUUID IsNotEmpty
  ```

### `POST /api/groups/create` *(manage)*
- Body: `CreateGroupDto` (`apps/server/src/core/group/dto/create-group.dto.ts`):
  ```
  name:        string    required IsString MinLength(2) MaxLength(100) @Transform(trim)
  description?: string   optional IsString
  userIds?:    string[]  optional IsArray ArrayMaxSize(50) IsUUID('all',{each:true})
  ```

### `POST /api/groups/update` *(manage)*
- Body: `UpdateGroupDto extends PartialType(CreateGroupDto)` plus:
  ```
  groupId: string  required IsUUID IsNotEmpty
  ```

### `POST /api/groups/members` *(read)*
- Body: merges `GroupIdDto` + `PaginationOptions`. Paginated members.

### `POST /api/groups/members/add` *(manage)*
- Body: `AddGroupUserDto extends GroupIdDto`:
  ```
  groupId: string    IsUUID
  userIds: string[]  IsArray ArrayMinSize(1) ArrayMaxSize(50) IsUUID('all',{each:true})
  ```

### `POST /api/groups/members/remove` *(manage)*
- Body: `RemoveGroupUserDto extends GroupIdDto`:
  ```
  groupId: string  IsUUID
  userId:  string  IsUUID
  ```

### `POST /api/groups/delete` *(manage)*
- Body: `GroupIdDto`.

---

## Spaces — `apps/server/src/core/space/space.controller.ts`

Controller class: `SpaceController`. Mount: `@Controller('spaces')`. Guards: `JwtAuthGuard`.

### `POST /api/spaces`
- Body: `PaginationOptions`. Returns the user's spaces with `membership: { userId, role }` enriched per row.

### `POST /api/spaces/info`
- Guard: `SpaceCaslAction.Read` on `Settings`. Body: `SpaceIdDto` (`apps/server/src/core/space/dto/space-id.dto.ts`):
  ```
  spaceId: string  required IsString IsNotEmpty
  ```
  (Note: `IsUUID` is commented out — slugs are accepted in practice.)
- Returns `Space & { membership: { userId, role, permissions: ability.rules } }`.

### `POST /api/spaces/create`
- Guard: `WorkspaceCaslAction.Manage` on `Space`. Body: `CreateSpaceDto` (`apps/server/src/core/space/dto/create-space.dto.ts`):
  ```
  name:        string  required IsString MinLength(2) MaxLength(100) @Transform(trim)
  description?: string optional IsString
  slug:        string  required IsAlphanumeric MinLength(2) MaxLength(100)
  ```

### `POST /api/spaces/update`
- Guard: `SpaceCaslAction.Manage` on `Settings`. Body: `UpdateSpaceDto extends PartialType(CreateSpaceDto)` (`apps/server/src/core/space/dto/update-space.dto.ts`):
  ```
  spaceId:                string  required IsString IsNotEmpty IsUUID
  disablePublicSharing?:  boolean optional IsBoolean
  allowViewerComments?:   boolean optional IsBoolean
  // inherited fields are now optional via PartialType
  ```

### `POST /api/spaces/delete`
- Guard: `SpaceCaslAction.Manage` on `Settings`. Body: `SpaceIdDto`.

### `POST /api/spaces/members`
- Guard: `SpaceCaslAction.Read` on `Member`. Body merges `SpaceIdDto` + `PaginationOptions`.

### `POST /api/spaces/members/add`
- Guard: `SpaceCaslAction.Manage` on `Member`. Body: `AddSpaceMembersDto extends SpaceIdDto` (`apps/server/src/core/space/dto/add-space-members.dto.ts`):
  ```
  spaceId:  string    IsString IsNotEmpty
  role:     string    IsEnum(SpaceRole)  // 'admin'|'writer'|'reader'
  userIds:  string[]  IsArray ArrayMaxSize(25) IsUUID('all',{each:true})
  groupIds: string[]  IsArray ArrayMaxSize(25) IsUUID('all',{each:true})
  ```
  Throws 400 if both `userIds` and `groupIds` are empty.

### `POST /api/spaces/members/remove`
- Guard: `SpaceCaslAction.Manage` on `Member`. Body: `RemoveSpaceMemberDto extends SpaceIdDto`:
  ```
  spaceId: string  required
  userId?: string  optional IsUUID IsNotEmpty
  groupId?: string optional IsUUID IsNotEmpty
  ```
  Controller's `validateIds` rejects requests that supply neither or both.

### `POST /api/spaces/members/change-role`
- Guard: `SpaceCaslAction.Manage` on `Member`. Body: `UpdateSpaceMemberRoleDto extends SpaceIdDto`:
  ```
  spaceId: string  required
  userId?: string  optional IsUUID
  groupId?: string optional IsUUID
  role:    string  IsEnum(SpaceRole)
  ```

### `POST /api/spaces/watched-ids`
- (Defined in `SpaceWatcherController` below — also mounted under `@Controller('spaces')`.) Returns the IDs of spaces the current user is watching.

### `POST /api/spaces/watch`, `POST /api/spaces/unwatch`, `POST /api/spaces/watch-status`
- (Defined in `SpaceWatcherController` below.)

---

## Pages — `apps/server/src/core/page/page.controller.ts`

Controller class: `PageController`. Mount: `@Controller('pages')`. Guards: `JwtAuthGuard`.

All endpoints first resolve the page via `PageRepo.findById`, check `PageAccessService.validateCanView`/`validateCanEdit`, then layer the space-level CASL ability when needed. Many endpoints emit audit events on success.

### `POST /api/pages/info`
- Body: `PageInfoDto extends PageIdDto` (`apps/server/src/core/page/dto/page.dto.ts`):
  ```
  pageId:          string  required IsString IsNotEmpty
  includeSpace?:   boolean optional IsBoolean
  includeContent?: boolean optional IsBoolean
  format?:         'json'|'markdown'|'html'  optional IsIn @Transform(toLowerCase)
  ```
- Returns the page including `content` rendered as JSON / markdown / HTML, plus `permissions: { canEdit, hasRestriction }`. Always fetches with `includeSpace, includeContent, includeCreator, includeLastUpdatedBy, includeContributors`.

### `POST /api/pages/labels`
- Body merges `PageIdDto` + `PaginationOptions`. Returns paginated labels attached to the page.

### `POST /api/pages/labels/add`
- Body: `AddLabelsDto extends PageIdDto` (`apps/server/src/core/label/dto/label.dto.ts`):
  ```
  pageId: string
  names:  string[]  IsArray ArrayMinSize(1) ArrayMaxSize(25)
                    IsString({each:true}) IsNotEmpty({each:true})
                    MaxLength(100,{each:true})
                    Matches /^[a-z0-9_-][a-z0-9_~-]*$/
                    @Transform(value.map(normalizeLabelName))
  ```

### `POST /api/pages/labels/remove`
- Body: `RemoveLabelDto extends PageIdDto`:
  ```
  pageId:  string
  labelId: string  IsUUID
  ```

### `POST /api/pages/backlinks-count`
- Body: `PageIdDto`. Returns `{ incoming: number, outgoing: number }`.

### `POST /api/pages/backlinks`
- Body merges `BacklinksListDto extends PageIdDto` + `PaginationOptions` (`apps/server/src/core/page/dto/backlink.dto.ts`):
  ```
  pageId:    string
  direction: 'incoming' | 'outgoing'  IsString IsIn IsNotEmpty
  ```

### `POST /api/pages/create`
- Body: `CreatePageDto` (`apps/server/src/core/page/dto/create-page.dto.ts`):
  ```
  title?:        string   optional IsString
  icon?:         string   optional IsString
  parentPageId?: string   optional IsString
  spaceId:       string   required IsUUID
  content?:      string|object  optional
  format?:       'json'|'markdown'|'html'  ValidateIf(content set)
                                            @Transform(toLowerCase||'json')
                                            IsIn(['json','markdown','html'])
  ```
- If `parentPageId` is provided, requires edit access on the parent. Otherwise requires `SpaceCaslAction.Create` on `Page`. Audits `PAGE_CREATED`.

### `POST /api/pages/update`
- Body: `UpdatePageDto extends PartialType(CreatePageDto)` (`apps/server/src/core/page/dto/update-page.dto.ts`):
  ```
  pageId:    string  required IsString
  content?:  string|object  optional
  operation?:'append'|'prepend'|'replace'  ValidateIf(content set) IsIn @Transform(toLowerCase)
  format?:   'json'|'markdown'|'html'      ValidateIf(content set) IsIn @Transform(toLowerCase||'json')
  ```
- Returns the updated page with the same `permissions` envelope as `info`.

### `POST /api/pages/delete`
- Body: `DeletePageDto extends PageIdDto`:
  ```
  pageId: string
  permanentlyDelete?: boolean  IsOptional IsBoolean
  ```
- If `permanentlyDelete` is true, requires `SpaceCaslAction.Manage` on `Settings` and calls `pageService.forceDelete` (audit `PAGE_DELETED`). Otherwise soft-deletes (audit `PAGE_TRASHED`).

### `POST /api/pages/restore`
- Body: `PageIdDto`. Requires `SpaceCaslAction.Edit` on `Page` and page-level edit permission. Audits `PAGE_RESTORED`. Returns the restored page with `includeHasChildren`.

### `POST /api/pages/recent`
- Body: merges `RecentPageDto` + `PaginationOptions` (`apps/server/src/core/page/dto/recent-page.dto.ts`):
  ```
  spaceId?: string  IsOptional IsString
  ```
- If `spaceId` is provided, requires `SpaceCaslAction.Read` on `Page` and returns space-scoped recent. Otherwise returns workspace-scoped recent.

### `POST /api/pages/created-by-user`
- Body merges `CreatedByUserDto` + `PaginationOptions` (`apps/server/src/core/page/dto/created-by-user.dto.ts`):
  ```
  userId?:  string  IsOptional IsUUID
  spaceId?: string  IsOptional IsUUID
  ```
- Defaults `userId` to the authenticated user. If `spaceId` given, requires `Read` on `Page`.

### `POST /api/pages/trash`
- Body merges `DeletedPageDto` + `PaginationOptions`:
  ```
  spaceId: string  IsString IsNotEmpty
  ```
- Requires `SpaceCaslAction.Edit` on `Page`. Returns paginated soft-deleted pages.

### `POST /api/pages/history`
- Body merges `PageIdDto` + `PaginationOptions`. Returns paginated `pageHistory` rows.

### `POST /api/pages/history/info`
- Body: `PageHistoryIdDto`:
  ```
  historyId: string  IsUUID
  ```

### `POST /api/pages/sidebar-pages`
- Body merges `SidebarPageDto` + `PaginationOptions` (`apps/server/src/core/page/dto/sidebar-page.dto.ts`):
  ```
  spaceId?: string  IsOptional IsUUID
  pageId?:  string  IsOptional IsString
  ```
- One of `spaceId` or `pageId` must be supplied. If only `pageId` is supplied the space is derived from the page. Returns paginated sidebar tree slice.

### `POST /api/pages/move-to-space`
- Body: `MovePageToSpaceDto`:
  ```
  pageId:  string  IsString IsNotEmpty
  spaceId: string  IsString IsNotEmpty
  ```
- Requires `SpaceCaslAction.Edit` on `Page` on **both** source and target space, plus page-level edit. Inaccessible children become root pages in the original space. Audits `PAGE_MOVED_TO_SPACE`.

### `POST /api/pages/duplicate`
- Body: `DuplicatePageDto`:
  ```
  pageId:   string  IsString IsNotEmpty
  spaceId?: string  IsOptional IsString
  ```
- With `spaceId` -> cross-space copy. Without -> in-place duplicate. Audits `PAGE_DUPLICATED`.

### `POST /api/pages/move`
- Body: `MovePageDto`:
  ```
  pageId:        string  IsString
  position:      string  IsString MinLength(5) MaxLength(12)
  parentPageId?: string|null  IsOptional IsString
  ```

### `POST /api/pages/breadcrumbs`
- Body: `PageIdDto`. Returns the ancestor chain.

### `POST /api/pages/watch`, `POST /api/pages/unwatch`, `POST /api/pages/watch-status`
- (Defined in `WatcherController` below — also mounted at `@Controller('pages')`.)

---

## Page Transclusions — `apps/server/src/core/page/transclusion/transclusion.controller.ts`

Controller class: `TransclusionController`. Mount: `@Controller('pages/transclusion')`. Guards: `JwtAuthGuard`.

### `POST /api/pages/transclusion/lookup`
- Body: `LookupDto` (`apps/server/src/core/page/transclusion/dto/lookup.dto.ts`):
  ```
  references: LookupReferenceDto[]  IsArray ArrayMaxSize(50) ValidateNested
    LookupReferenceDto:
      sourcePageId:   string  IsUUID
      transclusionId: string  IsString MaxLength(36)
  ```

### `POST /api/pages/transclusion/references`
- Body: `ReferencesDto`:
  ```
  sourcePageId:   string  IsUUID
  transclusionId: string  IsString
  ```

### `POST /api/pages/transclusion/unsync-reference`
- Body: `UnsyncReferenceDto`:
  ```
  referencePageId: string  IsUUID
  sourcePageId:    string  IsUUID
  transclusionId:  string  IsString
  ```

---

## Comments — `apps/server/src/core/comment/comment.controller.ts`

Controller class: `CommentController`. Mount: `@Controller('comments')`. Guards: `JwtAuthGuard`. Emits Socket.IO comment events via `WsService.emitCommentEvent` on mutations.

### `POST /api/comments/create`
- Body: `CreateCommentDto` (`apps/server/src/core/comment/dto/create-comment.dto.ts`):
  ```
  pageId:            string  IsString
  content:           any     IsJSON  // ProseMirror JSON serialized as string
  selection?:        string  IsOptional IsString
  type?:             'inline'|'page'  IsOptional IsIn
  parentCommentId?:  string  IsOptional IsUUID
  yjsSelection?:     { anchor:any, head:any }  IsOptional IsObject
                     // shape validated separately by zod (yjsSelectionSchema)
  ```
- Caller must pass `pageAccessService.validateCanComment`. Audits `COMMENT_CREATED`.

### `POST /api/comments` *(list)*
- Body merges `PageIdDto` (`{ pageId: string IsString }`) + `PaginationOptions`. Returns paginated comments for the page.

### `POST /api/comments/info`
- Body: `CommentIdDto`:
  ```
  commentId: string  IsUUID
  ```

### `POST /api/comments/update`
- Body: `UpdateCommentDto`:
  ```
  commentId: string  IsUUID
  content:   any     IsJSON
  ```
- Caller must own the comment or be a space admin. Service emits the WS `commentUpdated` / `commentResolved` event itself.

### `POST /api/comments/delete`
- Body: `CommentIdDto`. Owner can always delete; non-owners need `SpaceCaslAction.Manage` on `Settings`. Emits Socket.IO message `{ operation: 'commentDeleted', pageId, commentId }`. Audits `COMMENT_DELETED`.

Note: resolve / reopen is dispatched by `comment.service.update` based on the `content` payload (it sets `resolved` and emits `commentResolved` via the WS gateway); there is no dedicated `/resolve` endpoint in the MIT build.

---

## Attachments / Files — `apps/server/src/core/attachment/attachment.controller.ts`

Controller class: `AttachmentController`. Mount: `@Controller()` (empty — the routes carry full paths). Guards: per-route `JwtAuthGuard`.

### `POST /api/files/upload`
- Guard: `JwtAuthGuard`. `@UseInterceptors(FileInterceptor)`. Multipart `multipart/form-data` with fields:
  - file: required
  - `pageId`: form field, required (string)
  - `attachmentId`: form field, optional (must be a valid UUID if supplied)
- Server enforces file size = `environmentService.getFileUploadSizeLimit()` (bytes) and requires page-level edit. Returns the uploaded attachment record.

### `GET /api/files/:fileId/:fileName`
- Guard: `JwtAuthGuard`. `fileId` must be a UUID. Streams the file. Supports HTTP `Range` requests (206 partial content). Chat-owned attachments (with `aiChatId`) are restricted to the original uploader.

### `GET /api/files/public/:fileId/:fileName?jwt=<token>`
- **Public**. Verifies the `jwt` query parameter (type `JwtType.ATTACHMENT`) and matches the page/workspace embedded in the JWT. Streams the file.

### `POST /api/attachments/upload-image`
- Guard: `JwtAuthGuard`. Multipart upload of avatar / workspace icon / space icon. Form fields:
  - file: required (size limited to `MAX_AVATAR_SIZE`)
  - `type`: required (`AttachmentType` enum, must not be `File`)
  - `spaceId`: required only when `type === SpaceIcon`
- Workspace icon needs `WorkspaceCaslAction.Manage` on `Settings`; space icon needs `SpaceCaslAction.Manage` on `Settings`.

### `GET /api/attachments/img/:attachmentType/:fileName`
- No auth guard. `attachmentType` must be a non-`File` value of the `AttachmentType` enum. `fileName` must look like `<uuid>.<ext>`. Streams from local storage with `Cache-Control: private, max-age=86400`.

### `POST /api/files/info`
- Guard: `JwtAuthGuard`. Body: `AttachmentInfoDto`:
  ```
  attachmentId: string  IsUUID IsNotEmpty
  ```

### `POST /api/attachments/remove-icon`
- Guard: `JwtAuthGuard`. Body: `RemoveIconDto`:
  ```
  type:    AttachmentType  IsEnum  IsIn(['avatar','spaceIcon','workspaceIcon'])
  spaceId?: string  IsOptional IsUUID  (required when type='spaceIcon')
  ```

---

## Search — `apps/server/src/core/search/search.controller.ts`

Controller class: `SearchController`. Mount: `@Controller('search')`. Guards: class-wide `JwtAuthGuard`.

### `POST /api/search`
- Body: `SearchDTO`:
  ```
  query:      string  IsString IsNotEmpty
  spaceId?:   string  IsOptional IsString
  shareId?:   string  IsOptional IsString  // deleted server-side before processing
  creatorId?: string  IsOptional IsString
  limit?:     number  IsOptional IsNumber
  offset?:    number  IsOptional IsNumber
  ```
- If env `SEARCH_DRIVER === 'typesense'` it attempts to dispatch to the EE Typesense service (`./../../ee/typesense/services/page-search.service`). Otherwise uses `SearchService.searchPage`.

### `POST /api/search/suggest`
- Body: `SearchSuggestionDTO`:
  ```
  query:           string  IsString
  includeUsers?:   boolean IsOptional IsBoolean
  includeGroups?:  boolean IsOptional IsBoolean
  includePages?:   boolean IsOptional IsBoolean
  spaceId?:        string  IsOptional IsString
  limit?:          number  IsOptional IsNumber
  ```

### `POST /api/search/share-search` *(public)*
- Body: `SearchShareDTO extends SearchDTO`:
  ```
  shareId: string  IsString IsNotEmpty  // required, opposite of pageSearch
  spaceId?:string  IsOptional IsString
  // inherited query, creatorId, limit, offset
  ```
- `spaceId` is deleted server-side. Throws 400 if `shareId` missing.

---

## Shares — `apps/server/src/core/share/share.controller.ts`

Controller class: `ShareController`. Mount: `@Controller('shares')`. Guards: class-wide `JwtAuthGuard`; specific routes are `@Public()`.

### `POST /api/shares`
- Body: `PaginationOptions`. Returns shares created by the current user.

### `POST /api/shares/page-info` *(public)*
- Body: `ShareInfoDto`:
  ```
  shareId?: string  IsOptional IsString
  pageId?:  string  IsOptional IsString
  ```
  One of the two must be supplied. Returns `{ ...shareData, features: <license-resolved features> }`.

### `POST /api/shares/info` *(public)*
- Body: `ShareIdDto`:
  ```
  shareId: string  IsString IsNotEmpty
  ```
- Returns share record with the linked `sharedPage`.

### `POST /api/shares/transclusion/lookup` *(public)*
- Body: `ShareTransclusionLookupDto extends LookupDto`:
  ```
  shareId: string  IsString IsNotEmpty
  references: LookupReferenceDto[] (same as transclusion lookup)
  ```

### `POST /api/shares/for-page`
- Body: `SharePageIdDto`:
  ```
  pageId: string  IsString IsNotEmpty
  ```

### `POST /api/shares/create`
- Body: `CreateShareDto`:
  ```
  pageId:           string  IsString IsNotEmpty
  includeSubPages?: boolean IsOptional IsBoolean
  searchIndexing?:  boolean IsOptional IsBoolean
  ```
- Requires page edit; rejects restricted-ancestor pages and workspaces with `disablePublicSharing`. Audits `SHARE_CREATED`.

### `POST /api/shares/update`
- Body: `UpdateShareDto extends CreateShareDto`:
  ```
  shareId: string  IsString IsNotEmpty
  pageId?: string  IsOptional IsString   // overridden as optional
  includeSubPages?: boolean
  searchIndexing?:  boolean
  ```

### `POST /api/shares/delete`
- Body: `ShareIdDto`. Audits `SHARE_DELETED`.

### `POST /api/shares/tree` *(public)*
- Body: `ShareIdDto`. Returns `{ share, pageTree, features }`.

### Public share HTML (SEO) — `apps/server/src/core/share/share-seo.controller.ts`
Controller class: `ShareSeoController`. Mount: `@Controller('share')`. Excluded from the `/api` prefix by `main.ts`. Two routes:

### `GET /share/:shareId/p/:pageSlug` and `GET /share/p/:pageSlug`
- No auth. Serves the SPA `index.html` with rewritten `<title>` and `og:title`/`twitter:title` meta tags (and `noindex` when `searchIndexing` is false). Workspace is resolved manually (no DomainMiddleware on excluded paths). Falls back to plain `index.html` if no share is found.

---

## Notifications — `apps/server/src/core/notification/notification.controller.ts`

Controller class: `NotificationController`. Mount: `@Controller('notifications')`. Guards: `JwtAuthGuard`.

### `POST /api/notifications`
- Body: `ListNotificationsDto extends PaginationOptions`:
  ```
  type?: 'direct' | 'updates' | 'all'  IsOptional IsString IsIn (defaults to 'all')
  // plus inherited pagination fields
  ```

### `POST /api/notifications/unread-count`
- Returns `{ count: number }`.

### `POST /api/notifications/mark-read`
- Body: `MarkNotificationsReadDto`:
  ```
  notificationIds?: string[]  IsArray IsUUID(undefined,{each:true}) IsOptional
  ```
- Returns `void`.

### `POST /api/notifications/mark-all-read`
- No body. Returns `void`.

---

## Page Watchers — `apps/server/src/core/watcher/watcher.controller.ts`

Controller class: `WatcherController`. Mount: `@Controller('pages')`. Guards: `JwtAuthGuard`.

All endpoints require view access on the page.

### `POST /api/pages/watch`
- Body: `WatcherPageDto`:
  ```
  pageId: string  IsString IsNotEmpty
  ```
- Returns `{ watching: true }`.

### `POST /api/pages/unwatch`
- Same DTO. Returns `{ watching: false }`.

### `POST /api/pages/watch-status`
- Same DTO. Returns `{ watching: boolean }`.

## Space Watchers — `apps/server/src/core/watcher/space-watcher.controller.ts`

Controller class: `SpaceWatcherController`. Mount: `@Controller('spaces')`. Guards: `JwtAuthGuard`. Each route checks `SpaceCaslAction.Read` on `Settings`.

### `POST /api/spaces/watched-ids`
- No body. Returns the watched space IDs for the user.

### `POST /api/spaces/watch`
- Body: `SpaceWatcherDto`:
  ```
  spaceId: string  IsString IsNotEmpty
  ```
- Returns `{ watching: true }`.

### `POST /api/spaces/unwatch`
- Same DTO. Returns `{ watching: false }`.

### `POST /api/spaces/watch-status`
- Same DTO. Returns `{ watching: boolean }`.

---

## Favorites — `apps/server/src/core/favorite/favorite.controller.ts`

Controller class: `FavoriteController`. Mount: `@Controller('favorites')`. Guards: `JwtAuthGuard`.

### `POST /api/favorites/add`
- Body: `AddFavoriteDto`:
  ```
  type:        'page'|'space'|'template'  IsString IsNotEmpty IsIn
  pageId?:     string  IsOptional IsUUID
  spaceId?:    string  IsOptional IsUUID
  templateId?: string  IsOptional IsUUID
  ```
- Server enforces that exactly the right ID is present for each type (e.g. type=page -> pageId required; access is validated). Templates require workspace-scope; `space` requires user is a member.

### `POST /api/favorites/remove`
- Body: `RemoveFavoriteDto extends AddFavoriteDto` (same shape).

### `POST /api/favorites/ids`
- Body: `FavoriteIdsDto`:
  ```
  type:     'page'|'space'|'template'  IsString IsNotEmpty IsIn
  spaceId?: string  IsOptional IsUUID
  ```
- Returns the IDs of the user's favorites filtered by type.

### `POST /api/favorites`
- Body merges `ListFavoritesDto` + `PaginationOptions`:
  ```
  type?:    'page'|'space'|'template'  IsOptional IsString IsIn
  spaceId?: string  IsOptional IsUUID
  ```
- Paginated favorites list.

---

## Labels — `apps/server/src/core/label/label.controller.ts`

Controller class: `LabelController`. Mount: `@Controller('labels')`. Guards: `JwtAuthGuard`.

### `POST /api/labels`
- Body merges `ListLabelsDto` + `PaginationOptions`:
  ```
  type: LabelType  IsString IsIn([LabelType.PAGE])   // currently only 'page' supported
  ```

### `POST /api/labels/pages`
- Body merges `FindPagesByLabelDto` + `PaginationOptions`:
  ```
  labelId?: string  IsOptional IsUUID
  name?:    string  IsOptional IsString MaxLength(100) @Transform(normalizeLabelName)
  spaceId?: string  IsOptional IsUUID
  ```
- One of `labelId` or `name` is required; `name` resolution returns an empty cursor page if the label does not exist. If `spaceId` supplied, requires `SpaceCaslAction.Read` on `Page`.

(A `POST /api/labels/info` exists in source but is commented out — not callable.)

Add/remove label routes live on the **page** controller as `/api/pages/labels/add` and `/api/pages/labels/remove` (documented in the Pages section).

---

## Sessions — `apps/server/src/core/session/session.controller.ts`

Controller class: `SessionController`. Mount: `@Controller('sessions')`. Guards: `JwtAuthGuard`.

### `POST /api/sessions`
- No body. Returns `{ sessions: ActiveSession[] }` for the current user/workspace, marking the current session via the `sessionId` extracted from the request.

### `POST /api/sessions/revoke`
- Body: `RevokeSessionDto`:
  ```
  sessionId: string  IsUUID IsNotEmpty
  ```
- Throws 400 if the supplied sessionId equals the current session (use `/auth/logout` instead).

### `POST /api/sessions/revoke-all`
- No body. Revokes every session except the current one. Throws 400 if no current session is on the request.

---

## Export — `apps/server/src/integrations/export/export.controller.ts`

Controller class: `ExportController`. Mount: `@Controller()` (empty). Per-route `JwtAuthGuard`.

### `POST /api/pages/export`
- Body: `ExportPageDto`:
  ```
  pageId:               string  IsString IsNotEmpty
  format:               'html'|'markdown'  IsString IsIn
  includeChildren?:     boolean IsOptional IsBoolean
  includeAttachments?:  boolean IsOptional IsBoolean
  ```
- Streams either a single file (HTML/markdown) with appropriate `Content-Type` + `Content-Disposition: attachment`, or a `.zip` when there are attachments / children. Audits `PAGE_EXPORTED`.

### `POST /api/spaces/export`
- Body: `ExportSpaceDto`:
  ```
  spaceId:              string  IsString IsNotEmpty
  format:               'html'|'markdown'  IsString IsIn
  includeAttachments?:  boolean IsOptional IsBoolean
  ```
- Requires `SpaceCaslAction.Manage` on `Settings`. Streams a zip. Audits `SPACE_EXPORTED`.

Note: there is no built-in PDF export endpoint in the MIT server — PDF export is handled client-side via the editor.

---

## Import — `apps/server/src/integrations/import/import.controller.ts`

Controller class: `ImportController`. Mount: `@Controller()` (empty). Per-route `JwtAuthGuard` + `FileInterceptor`.

### `POST /api/pages/import`
- Multipart `multipart/form-data`:
  - file: required, extension in `['.md', '.html', '.docx', '.pdf']`, max 30 MB
  - `spaceId`: form field, required (string)
- Requires `SpaceCaslAction.Edit` on `Page`. Audits `PAGE_CREATED` with `source ∈ {markdown, html, docx, pdf}`. Returns the created page.

### `POST /api/pages/import-zip`
- Multipart:
  - file: required, `.zip` only, max size = `environmentService.getFileImportSizeLimit()`
  - `spaceId`: required
  - `source`: required, must be in `['generic', 'notion', 'confluence']`
- Returns the import descriptor from `ImportService.importZip`. Audits `PAGE_IMPORTED`.

## File Tasks — `apps/server/src/integrations/import/file-task.controller.ts`

Controller class: `FileTaskController`. Mount: `@Controller('file-tasks')`. Per-route `JwtAuthGuard`.

### `POST /api/file-tasks`
- Body: `PaginationOptions`. Requires `WorkspaceCaslAction.Manage` on `Settings`. Returns cursor-paginated `fileTasks` rows scoped to spaces the user is a member of.

### `POST /api/file-tasks/info`
- Body: `FileTaskIdDto`:
  ```
  fileTaskId: string  IsUUID IsNotEmpty
  ```
- Requires `SpaceCaslAction.Read` on `Page` for the file task's space.

---

## Health — `apps/server/src/integrations/health/health.controller.ts`

Controller class: `HealthController`. Mount: `@Controller('health')`. No guard.

### `GET /api/health`
- Decorated `@SkipTransform()` + `@HealthCheck()`. Runs `postgres.pingCheck('database')` and `redis.pingCheck('redis')`. Returns the standard Terminus health-check shape `{ status, info, error, details }`.

### `GET /api/health/live`
- Returns the literal string `'ok'`.

---

## robots.txt — `apps/server/src/integrations/security/robots.txt.controller.ts`

Controller class: `RobotsTxtController`. Mount: `@Controller('robots.txt')`. Excluded from the `/api` prefix.

### `GET /robots.txt`
- `@SkipTransform()`. Returns the body:
  ```
  User-Agent: *
  Disallow: /login
  Disallow: /forgot-password
  ```

---

## Version — `apps/server/src/integrations/security/version.controller.ts`

Controller class: `VersionController`. Mount: `@Controller('version')`. Class-wide `JwtAuthGuard`.

### `POST /api/version`
- No body. Returns the deployed version via `versionService.getVersion()`. Throws 404 when running in cloud mode (cloud has no version endpoint).

---

## App / Static — `apps/server/src/app.controller.ts` + `apps/server/src/integrations/static/static.module.ts`

### `GET /api`
- Controller class: `AppController`. Returns `appService.getHello()` (a "Hello World"-style response).

### `GET *` (catch-all SPA)
- Registered by `StaticModule` via Fastify static serving from `client/dist`. Serves `index.html` with a `<!--window-config-->` placeholder replaced by `window.CONFIG` (env-sourced configuration). Cache headers set to no-cache so SPA reloads always pick up the latest client.

---

## Collaboration HTTP (stats) — `apps/server/src/collaboration/server/collaboration.controller.ts`

Controller class: `CollaborationController`. Mount: `@Controller('collab')`. No guard.

### `GET /api/collab/stats`
- Returns `{ connections: number, documents: number }` from the running Hocuspocus instance.

---

# WebSocket Channels

Docmost runs two independent WebSocket servers in the same Nest process.

## 1. Hocuspocus (Yjs CRDT) — `/collab`

- **Module**: `apps/server/src/collaboration/collaboration.module.ts`, gateway: `apps/server/src/collaboration/collaboration.gateway.ts`.
- **Adapter**: `apps/server/src/collaboration/adapter/collab-ws.adapter.ts` — registers a raw `ws` server on path `/collab`.
- **Document name format**: `page.<pageId>`. `apps/server/src/collaboration/collaboration.util.ts` defines:
  ```ts
  export function getPageId(documentName: string) {
    return documentName.split('.')[1];
  }
  ```
- **Auth**: handled by `AuthenticationExtension` (`apps/server/src/collaboration/extensions/authentication.extension.ts`). On `onAuthenticate` it calls `tokenService.verifyJwt(token, JwtType.COLLAB)`. The client obtains this JWT by calling `POST /api/auth/collab-token` (cookie auth) which returns `{ token }`.
  Auth pipeline:
  1. Verify JWT (`JwtType.COLLAB`) → extract `sub` (userId) + `workspaceId`.
  2. Load user, reject if disabled (`isUserDisabled`).
  3. Load page; 404 if missing.
  4. Resolve highest space role via `SpaceMemberRepo.getUserSpaceRoles`. Reject if no role.
  5. Apply page-level permissions via `PagePermissionRepo.canUserEditPage`:
     - If `hasAnyRestriction` and `!canAccess` → reject.
     - If `hasAnyRestriction` and `!canEdit` → `connectionConfig.readOnly = true`.
     - Otherwise if `userSpaceRole === SpaceRole.READER` → readOnly.
  6. Soft-deleted pages → readOnly.
  Context returned to subsequent extensions: `{ user }`.
- **Persisted Yjs field**: `default` XmlFragment (Tiptap default). The Tiptap extension list applied to the YDoc is in `apps/server/src/collaboration/collaboration.util.ts` and includes: StarterKit, Heading, UniqueID, Comment, TextAlign, Indent, Superscript, SubScript, Highlight, Typography, TextStyle, Color, TaskList, MathInline, MathBlock, Details, CustomTable, Youtube, TiptapImage, TiptapVideo, TiptapAudio, TiptapPdf, Callout, Attachment, CustomCodeBlock, Drawio, Excalidraw, Embed, Mention, Subpages, Columns, Status, TransclusionSource, TransclusionReference.
- **Persistence** (`apps/server/src/collaboration/extensions/persistence.extension.ts`):
  - `onLoadDocument`: if `pages.ydoc` (binary) exists, apply it as a Yjs update. Else, if `pages.content` (Tiptap JSON) exists, convert via `TiptapTransformer.toYdoc(content, 'default', tiptapExtensions)`. Else, return a fresh `Y.Doc()`.
  - `onStoreDocument`: serialize via `TiptapTransformer.fromYdoc(document, 'default')` into Tiptap JSON, encode `Y.encodeStateAsUpdate(document)` to a binary `Buffer`, derive plain text via `jsonToText`. Within a transaction, update `pages.content` (jsonb), `pages.textContent`, `pages.ydoc` (bytea), `pages.lastUpdatedById`, `pages.contributorIds`. Skips writes if the new JSON is `isDeepStrictEqual` to the existing content.
  - Side effects on save: re-sync `page_transclusions` + `page_transclusion_references`, enqueue history (`HISTORY_QUEUE`, `PAGE_HISTORY`) with `HISTORY_INTERVAL=5min` (or `HISTORY_FAST_INTERVAL=1min` for pages <5 min old), enqueue user-mention notifications (`NOTIFICATION_QUEUE`, `PAGE_MENTION_NOTIFICATION`), and enqueue AI re-index (`AI_QUEUE`, `PAGE_CONTENT_UPDATED`).
  - Debounce settings (`CollaborationGateway` constructor): `debounce: 10000`, `maxDebounce: 45000`, `unloadImmediately: false`.
- **Redis sync extension** (`apps/server/src/collaboration/extensions/redis-sync`): mirrors awareness/state to other server replicas via Redis pub/sub (prefix `collab`, msgpackr-encoded). Disabled when `isCollabDisableRedis()`.
- **Custom Yjs events** (`apps/server/src/collaboration/collaboration.handler.ts` — invoked through Redis sync, not user-facing):
  - `alterState(documentName, { pageId })` — no-op placeholder.
  - `setCommentMark(documentName, { yjsSelection, commentId, resolved, user })` — applies a `comment` mark at a Yjs selection on the `default` XmlFragment.
  - `resolveCommentMark(documentName, { commentId, resolved, user })` — toggles the `resolved` attribute on every `comment` mark whose `commentId` matches.
  - `updatePageContent(documentName, { prosemirrorJson, operation, user })` — applies `replace` / `append` / `prepend` on the YDoc fragment.
- **`GET /api/collab/stats`** (HTTP, not WS) reports `{ connections, documents }`.

## 2. Socket.IO Tree / Comment / Notification Gateway — `apps/server/src/ws/`

- **Gateway**: `apps/server/src/ws/ws.gateway.ts` — `@WebSocketGateway({ cors: { origin: '*' }, transports: ['websocket'] })`. Path uses the Socket.IO default (`/socket.io`).
- **Adapter**: `apps/server/src/ws/adapter/ws-redis.adapter.ts` — Redis pub/sub adapter (`@socket.io/redis-adapter`). Wired in `main.ts` before the server starts.
- **Auth on connect** (`handleConnection`): parses cookies, verifies `authToken` as `JwtType.ACCESS` via `TokenService.verifyJwt`. On failure emits `Unauthorized` and disconnects. On success:
  - `client.data.userId = userId`
  - Joins three room types:
    - `user-<userId>` (`getUserRoomName`)
    - `workspace-<workspaceId>` (literal string)
    - `space-<spaceId>` per the user's joined spaces (`getSpaceRoomName(id)` → `space-<spaceId>`)
- **Client → server**: single event name `'message'` (`@SubscribeMessage('message')`). The payload is processed by `WsService.handleTreeEvent(client, data)` if `WsService.isTreeEvent(data)` matches (i.e. `data.operation` ∈ `TREE_EVENTS` and `data.spaceId` set).
- **`TREE_EVENTS`** (`apps/server/src/ws/ws.utils.ts`):
  ```ts
  export const TREE_EVENTS = new Set([
    'updateOne',
    'addTreeNode',
    'moveTreeNode',
    'deleteTreeNode',
    'refetchRootTreeNodeEvent',
  ]);
  ```
- The other commented `@SubscribeMessage` blocks for `'join-room'` / `'leave-room'` are disabled — no other inbound events are accepted.

### Authoritative payload shapes (from `apps/client/src/features/websocket/types/types.ts`)

All messages over this channel use a single event name (`'message'`) and tag themselves with an `operation` field:

```ts
type InvalidateEvent = {
  operation: 'invalidate';
  spaceId: string;
  entity: string[];      // e.g. ['pages']
  id?: string;
};

type CommentCreatedEvent = {
  operation: 'commentCreated';
  pageId: string;
  comment: IComment;
};

type CommentUpdatedEvent = {
  operation: 'commentUpdated';
  pageId: string;
  comment: IComment;
};

type CommentDeletedEvent = {
  operation: 'commentDeleted';
  pageId: string;
  commentId: string;
};

type CommentResolvedEvent = {
  operation: 'commentResolved';
  pageId: string;
  comment: IComment;
};

type UpdateEvent = {
  operation: 'updateOne';
  spaceId: string;
  entity: string[];      // e.g. ['pages']
  id: string;
  payload: Partial<IPage>;
};

type DeleteEvent = {
  operation: 'deleteOne';
  spaceId: string;
  entity: string[];
  id: string;
  payload?: Partial<IPage>;
};

type AddTreeNodeEvent = {
  operation: 'addTreeNode';
  spaceId: string;
  payload: {
    parentId: string;
    index: number;
    data: SpaceTreeNode;     // { id, slugId, name, title, icon, position, spaceId, parentPageId, creatorId, hasChildren, children: [] }
  };
};

type MoveTreeNodeEvent = {
  operation: 'moveTreeNode';
  spaceId: string;
  payload: {
    id: string;
    parentId: string;
    oldParentId: string | null;
    index: number;
    position: string;
    pageData: Partial<IPage>;
  };
};

type DeleteTreeNodeEvent = {
  operation: 'deleteTreeNode';
  spaceId: string;
  payload: { node: SpaceTreeNode };
};

type RefetchRootTreeNodeEvent = {
  operation: 'refetchRootTreeNodeEvent';
  spaceId: string;
};

type VerificationUpdatedEvent = {
  operation: 'verificationUpdated';
  pageId: string;
};
```

The discriminated union `WebSocketEvent` is sent in both directions over the same `'message'` event.

### Server → server-only event types (broadcast by the server, not emitted by clients)

- **`'commentCreated'`, `'commentUpdated'`, `'commentResolved'`** — emitted from `CommentService` (resolve/update path) and `CommentController` via `WsService.emitCommentEvent(spaceId, pageId, data)`. Filtered through the page permission check (see "Permission filtering" below).
- **`'commentDeleted'`** — emitted by `CommentController.delete` after a successful delete (see comment.controller.ts).
- **`'invalidate'`** and **`'deleteOne'`** — emitted from various services (notifications, page lifecycle) via `WsService.emitToSpaceExceptUsers` / `emitToUsers` / direct `server.to(room).emit('message', ...)`.
- **`'verificationUpdated'`** — emitted when a page's verification info changes (handled client-side by `use-query-subscription` invalidating the query cache).
- **`'addTreeNode'`/`'deleteTreeNode'`** — also emitted by the server when permissions on a restricted page change. `WsTreeService` (`apps/server/src/ws/ws-tree.service.ts`):
  - `notifyPermissionGranted(page, userIds)` — emits an `addTreeNode` to `user-<id>` rooms so the new viewers see the page appear in their sidebar.
  - `notifyPageRestricted(page, excludeUserId)` — emits a `deleteTreeNode` to everyone in the space room except the actor.

### Client-broadcast tree events (relay only)

For `addTreeNode`, `moveTreeNode`, `deleteTreeNode`, `updateOne`, `refetchRootTreeNodeEvent` the server only relays the message to other clients in the matching `space-<spaceId>` room — it does **not** mutate database state from these events. The client must call the REST API first (e.g. `/api/pages/move`) and emit the WS event for instant peer updates.

The exact relay logic in `WsService.handleTreeEvent`:
1. Resolve the room name `space-<spaceId>`. If the sender is not in that room, drop the message.
2. For `refetchRootTreeNodeEvent`, broadcast to everyone else in the room unconditionally.
3. Otherwise check `spaceHasRestrictions(spaceId)` (cached 30 s under `ws:space-restrictions:<spaceId>`). If no restrictions, broadcast to the rest of the room.
4. If restrictions exist, extract the relevant pageId from the payload:
   - `addTreeNode` → `payload.data.id`
   - `moveTreeNode` → `payload.id`
   - `deleteTreeNode` → `payload.node.id`
   - `updateOne` → `id`
5. Check `pagePermissionRepo.hasRestrictedAncestor(pageId)`. If not restricted, broadcast to the room.
6. Otherwise call `broadcastToAuthorizedUsers(room, senderUserId, pageId, data)`, which fetches all sockets in the room, groups them by `userId`, asks `pagePermissionRepo.getUserIdsWithPageAccess(pageId, candidates)`, and emits only to authorized users.

### Cache invalidation helper

- `WsService.invalidateSpaceRestrictionCache(spaceId)` removes `ws:space-restrictions:<spaceId>` after permission changes.

### Additional notification channel

The client also listens to a separate event name `'notification'` over the same Socket.IO socket (`apps/client/src/features/notification/hooks/use-notification-socket.ts`). The server-side emitter for it is in the notification subsystem (the handler simply calls `queryClient.invalidateQueries({ queryKey: NOTIFICATION_KEY })`). Payload is opaque to the client.

### Client connection details

- The browser client (`apps/client/src/features/user/user-provider.tsx`) calls:
  ```ts
  const newSocket = io(SOCKET_URL, {
    transports: ['websocket'],
    withCredentials: true,
  });
  ```
  where `SOCKET_URL` is `undefined` (constants.ts), so the client connects to the same origin on the default `/socket.io` path. Authentication relies on the `authToken` HTTP cookie being sent with the WebSocket handshake (hence `withCredentials: true`).

---

## Notes / Limitations

- The MIT build does not register controllers for: MFA, SSO/OAuth/OIDC, SAML, SCIM, LDAP, billing/Stripe, MCP, AI chat, Typesense search, audit log retrieval, license management, group sync, or page verification UI. These are all under `apps/server/src/ee/...` which is a private submodule (`https://github.com/docmost/ee`) and absent from the open-source repository tree. The main code references them only via dynamic `try { require('./ee/...') } catch` blocks (see `auth.controller.ts` MFA branch, `search.controller.ts` Typesense branch, `app.module.ts` `enterpriseModules` block).
- The `mcp` path is excluded from the `/api` global prefix in `main.ts` so EE can mount it at the root, but no controller is defined in this repo.
- The exclusions `/api/sso/google`, `/api/workspace/create`, `/api/workspace/joined`, `/api/workspace/find-by-email`, and `/api/billing/stripe/webhook` listed in the Fastify `preHandler` hook all refer to EE controllers — they are listed there so the EE controllers can run before the workspace-resolution middleware fires.
- `WsService.isTreeEvent` accepts only `data.operation` values from `TREE_EVENTS` *and* requires `data.spaceId`. Comment / invalidate / verificationUpdated events sent by clients to the server will be silently dropped — those operations are server-emitted only.
- `LabelController` `info` is commented out — only `POST /api/labels` and `POST /api/labels/pages` are live.
- All `@Post` "action" routes are intentionally non-RESTful (action verbs in path, body required for everything). The codebase prefers JSON body parameters over query strings or path params, except where path params are unavoidable (file streaming, share SEO).
