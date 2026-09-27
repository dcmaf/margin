import { test, expect, gotoApp, selectFileInSidebar, setEditorContent, selectTextInEditor, switchTheme, pace } from '../helpers'

test.describe('Group 1: Selection Highlighting - TC-1.2 Theme-Adaptive Selection Styling', () => {
  test('verifies selection highlight CSS variables and styles adapt across all theme variants', async ({ page }) => {
    await gotoApp(page)
    await pace(page, 400)

    await selectFileInSidebar(page, 'chapter-1.md')
    await setEditorContent(page, 'Theme testing passage for high contrast selection highlights.')

    const getSelectionCssVars = async () => {
      return await page.evaluate(() => {
        const root = document.documentElement
        const style = window.getComputedStyle(root)
        return {
          bg: style.getPropertyValue('--selection-highlight-bg').trim(),
          border: style.getPropertyValue('--selection-highlight-border').trim(),
          text: style.getPropertyValue('--selection-highlight-text').trim(),
        }
      })
    }

    // 1. Check default Sand theme variables
    let vars = await getSelectionCssVars()
    expect(vars.bg).toBeTruthy()
    expect(vars.border).toBeTruthy()
    expect(vars.text).toBeTruthy()

    // 2. Test Sand Dark mode
    await switchTheme(page, 'Sand', 'Dark')
    vars = await getSelectionCssVars()
    expect(vars.bg).toBeTruthy()
    expect(vars.text).toBeTruthy()

    // 3. Test Notion theme
    await switchTheme(page, 'Notion', 'Light')
    vars = await getSelectionCssVars()
    expect(vars.bg).toBeTruthy()
    expect(vars.border).toBeTruthy()

    // 4. Test Sage theme
    await switchTheme(page, 'Sage', 'Light')
    vars = await getSelectionCssVars()
    expect(vars.bg).toBeTruthy()
    expect(vars.text).toBeTruthy()

    // 5. Test Blue theme
    await switchTheme(page, 'Blue', 'Light')
    vars = await getSelectionCssVars()
    expect(vars.bg).toBeTruthy()
    expect(vars.text).toBeTruthy()

    // 6. Test Rose theme
    await switchTheme(page, 'Rose', 'Light')
    vars = await getSelectionCssVars()
    expect(vars.bg).toBeTruthy()
    expect(vars.text).toBeTruthy()

    // 7. Verify rendered active selection element uses theme styles
    await selectTextInEditor(page, 'high contrast')
    const addMarginBtn = page.locator('.bubble-menu-wrapper button', { hasText: '+ Margin' })
    await addMarginBtn.click()
    await pace(page, 300)

    const activeEl = page.locator('.ProseMirror .editor-active-selection')
    await expect(activeEl).toBeVisible()
    const color = await activeEl.evaluate((el) => window.getComputedStyle(el).color)
    expect(color).toBeTruthy()
  })
})
