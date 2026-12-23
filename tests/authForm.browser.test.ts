import { describe, expect, it } from 'vitest'
import { findBrowserPath } from '../server/screenshot'
import { fixtureUrl, pagePerTest } from './browser'

/* The sign-in page's one full navigation, which authForm.test.tsx can only record: everything else
   the form does, its sign-up errors and the instance's sign-in policy, is tested there. */
describe.skipIf(!findBrowserPath())('sign-in policy', () => {
  const pages = pagePerTest()

  it('keeps the rest of the query when the visitor asks for the card', async () => {
    const page = await pages.open()
    const login = encodeURIComponent(JSON.stringify({ enabled: true, displayName: 'Zitadel', ssoAutoRedirect: true }))
    await page.goto(`${fixtureUrl('authForm.html')}?login=${login}&redirect_to=%2Fc%2Fabc`)
    await page.waitForFunction(() => location.hash === '#idp')
    await page.evaluate(() => {
      ;[...document.querySelectorAll('button')].find((b) => b.textContent?.includes('Sign in another way'))?.click()
    })
    /* a full navigation: wait for the card the new page draws, not the URL */
    await page.waitForFunction(() =>
      [...document.querySelectorAll('button')].some((b) => b.textContent?.includes('Sign in with Zitadel')),
    )
    expect(await page.evaluate(() => new URLSearchParams(location.search).get('manual'))).toBe('1')
    expect(await page.evaluate(() => new URLSearchParams(location.search).get('redirect_to'))).toBe('/c/abc')
  })
})
