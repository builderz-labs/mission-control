import { expect, test } from '@playwright/test'

test('installed assets are public, protected panels still require login and retry keeps the URL', async ({ page, context }) => {
  await page.goto('/tasks?view=board')
  await expect(page).toHaveURL(/\/login\?view=board$/)
  const manifest = await page.locator('link[rel="manifest"]').getAttribute('href')
  expect(manifest).toBe('/mc.webmanifest')
  const response = await context.request.get('/mc.webmanifest')
  expect(response.headers()['content-type']).toContain('application/manifest+json')
  const app = await response.json()
  expect(app).toMatchObject({ start_url: '/', display: 'standalone', scope: '/', id: '/' })
  for (const icon of app.icons) {
    const png = await context.request.get(new URL(icon.src, response.url()).href)
    expect(png.headers()['content-type']).toContain('image/png')
  }

  await page.evaluate(async () => { await navigator.serviceWorker.ready })
  await context.setOffline(true)
  try {
    await page.goto('/tasks?view=board')
    await expect(page.getByRole('heading', { name: 'Mission Control is unreachable' })).toBeVisible()
    await page.reload()
    await expect(page.getByRole('link', { name: 'Try again' })).toBeVisible()
    expect(await page.evaluate(() => caches.keys())).toEqual([])
  } finally {
    await context.setOffline(false)
  }
  await page.getByRole('link', { name: 'Try again' }).focus()
  await page.keyboard.press('Enter')
  await expect(page).toHaveURL(/\/login\?view=board$/)
  await expect(page.locator('input[type="password"]')).toBeVisible()
})

for (const width of [320, 1280]) {
  test(`installation guidance reflows at ${width}px and 200% text`, async ({ page }) => {
    await page.setViewportSize({ width, height: 640 })
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'userAgent', { value: 'iPhone Safari' })
      window.addEventListener('beforeinstallprompt', event => {
        event.preventDefault()
        event.stopImmediatePropagation()
      })
    })
    await page.goto('/login')
    await page.locator('html').evaluate(node => { node.style.fontSize = '200%' })
    const summary = page.getByText('How to install Mission Control')
    await summary.focus()
    await page.keyboard.press('Enter')
    const instructions = page.getByText(/Open this page in Safari/)
    await expect(instructions).toBeVisible()
    expect(await instructions.evaluate(node => node.getBoundingClientRect().right <= innerWidth && node.scrollWidth <= node.clientWidth)).toBe(true)
    await page.keyboard.press('Space')
    await expect(instructions).toBeHidden()
    await page.evaluate(() => window.dispatchEvent(new Event('appinstalled')))
    await expect(summary).toBeHidden()
  })
}
