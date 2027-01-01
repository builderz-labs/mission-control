import { expect, test } from '@playwright/test'

test.use({ viewport: { width: 320, height: 640 }, hasTouch: true, locale: 'en-US' })

test('mobile navigation keeps Overview on one line at 200% text size', async ({ page }) => {
  const login = await page.request.post('/api/auth/login', {
    // Give this synthetic browser its own login budget, independent of CSRF and login-flow tests.
    headers: { 'x-real-ip': '192.0.2.76' },
    data: {
      username: process.env.AUTH_USER || 'testadmin',
      password: process.env.AUTH_PASS || 'testpass1234!',
    },
  })
  await expect(login).toBeOK()
  await page.route('**/api/onboarding', route => route.fulfill({ json: { completed: true } }))
  await page.goto('/', { waitUntil: 'domcontentloaded' })

  const nav = page.getByRole('navigation', { name: 'Main navigation' })
  const overview = nav.getByRole('button', { name: 'Overview', exact: true })
  await expect(overview).toHaveAttribute('aria-current', 'page')
  await page.evaluate(async () => {
    document.documentElement.style.fontSize = '200%'
    await document.fonts.ready
  })

  const label = overview.getByText('Overview', { exact: true })
  await expect(label).toBeVisible()
  const layout = await label.evaluate(element => ({
    lines: Math.round(element.getBoundingClientRect().height / parseFloat(getComputedStyle(element).lineHeight)),
    fits: element.scrollWidth <= element.clientWidth && document.documentElement.scrollWidth <= innerWidth,
  }))
  expect(layout).toEqual({ lines: 1, fits: true })
})
