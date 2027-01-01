export function hostConfig(env = process.env) {
  const host = env.MC_LOCAL_PROVIDER_HOST
  const account = env.MC_LOCAL_PROVIDER_ACCOUNT
  const origin = env.MC_LOCAL_PROVIDER_ORIGIN
  const workspace = Number(env.MC_LOCAL_PROVIDER_WORKSPACE)
  const label = /^[a-zA-Z0-9._-]{1,64}$/
  if (!host || !account || !label.test(host) || !label.test(account) ||
      !origin?.startsWith('https://') || !Number.isSafeInteger(workspace) || workspace < 1) return null
  try {
    if (new URL(origin).origin !== origin) return null
  } catch { return null }
  return { host, account, origin, workspace }
}
