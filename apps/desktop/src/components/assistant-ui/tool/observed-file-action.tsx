import { useStore } from '@nanostores/react'

import { useComposerScope } from '@/app/chat/composer/scope'
import { useSessionView } from '@/app/chat/session-view'
import { Button } from '@/components/ui/button'
import { Codicon } from '@/components/ui/codicon'
import { useI18n } from '@/i18n'
import { localPreviewTarget } from '@/lib/local-preview'
import { isSamePath, isUnderPath, isWindowsAbsolutePath } from '@/lib/path-compare'
import { getPreviewScope, openPreview } from '@/store/preview'
import { $activeGatewayProfile, normalizeProfileKey } from '@/store/profile'
import { $connection } from '@/store/session'
import { $focusedSessionIsTile } from '@/store/session-focus'
import { knownOwnerForSession } from '@/store/session-states'

// The generic preview classifier assumes unknown extensions are text until
// read. Only offer known source types here; never probe the filesystem.
const SOURCE_FILE =
  /\.(?:c|cc|cpp|cs|css|go|graphql|h|hpp|java|[cm]?[jt]sx?|json|kt|lua|php|pyi?|rb|rs|sh|sql|swift|toml|txt|ya?ml|zsh)$/i

function unsafePath(value: string) {
  const path = value.replace(/\\/g, '/')

  return (
    !value ||
    value !== value.trim() ||
    path.includes('//') ||
    /[^\p{L}\p{N}_ .+@()\-/]/u.test(path.replace(/^[A-Za-z]:\//, '/')) ||
    /(?:^|\/)(?:\.\.[ .]*|\.git|\.ssh|\.env[^/]*)(?:\/|$)/i.test(path)
  )
}

export function observedFileTarget(path: string, cwd: string) {
  if (
    !SOURCE_FILE.test(path) ||
    unsafePath(path) ||
    unsafePath(cwd) ||
    !(cwd.startsWith('/') || isWindowsAbsolutePath(cwd)) ||
    path.startsWith('\\') ||
    (!isWindowsAbsolutePath(cwd) && (path.includes('\\') || cwd.includes('\\')))
  ) {
    return null
  }

  const target = localPreviewTarget(path, cwd)

  return target?.kind === 'file' &&
    target.previewKind === 'text' &&
    target.path &&
    isUnderPath(cwd, target.path) &&
    !isSamePath(cwd, target.path)
    ? target
    : null
}

export function ObservedFileAction({ path }: { path: string }) {
  const { t } = useI18n()
  const session = useSessionView()
  const scope = useComposerScope()
  const cwd = useStore(session.$cwd)
  const storedId = useStore(session.$storedId)
  const transcriptId = useStore(session.$transcriptStoredId)
  const runtimeId = useStore(session.$runtimeId)
  const connection = useStore($connection)
  const profile = normalizeProfileKey(useStore($activeGatewayProfile))
  const tileFocused = useStore($focusedSessionIsTile)
  // Same primary identity as ChatRuntimeBoundary: a named connection is
  // common even for the main chat, and legacy local descriptors omit the id.
  const connectionId = connection?.connectionId || (connection?.mode === 'local' ? 'local' : null)
  const target = observedFileTarget(path, cwd)

  function ownsPreview() {
    const owner = knownOwnerForSession(runtimeId) ?? knownOwnerForSession(storedId)
    const ownerProfile = typeof owner === 'string' ? owner : owner?.targetProfile || owner?.profile

    return (
      session.kind === 'primary' &&
      scope.target === 'main' &&
      !tileFocused &&
      Boolean(runtimeId || storedId) &&
      (!transcriptId || transcriptId === storedId) &&
      (!scope.connectionId || scope.connectionId === connectionId) &&
      (!scope.profile || normalizeProfileKey(scope.profile) === profile) &&
      (!ownerProfile || normalizeProfileKey(ownerProfile) === profile) &&
      (typeof owner !== 'object' || !owner || owner.connectionId === connectionId) &&
      getPreviewScope() === profile
    )
  }

  if (!target || !ownsPreview()) {
    return null
  }

  return (
    <Button
      onClick={() => {
        // The transcript can still be mounted for one frame during a switch.
        if (
          session.$storedId.get() === storedId &&
          session.$runtimeId.get() === runtimeId &&
          session.$transcriptStoredId.get() === transcriptId &&
          session.$cwd.get() === cwd &&
          $connection.get() === connection &&
          normalizeProfileKey($activeGatewayProfile.get()) === profile &&
          !$focusedSessionIsTile.get() &&
          ownsPreview()
        ) {
          openPreview(target, storedId, runtimeId, profile, connectionId)
        }
      }}
      size="xs"
      title={target.path}
      type="button"
      variant="ghost"
    >
      <Codicon name="go-to-file" />
      {t.statusStack.coding.openFile}
    </Button>
  )
}
