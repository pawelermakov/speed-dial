// Hold the page's first permissions check so the subsequent profile lookup
// sees the new account even though the user acted on the previous one.
export async function switchDuringAccountLookup(driver, action, changeAccount) {
  await driver.evaluate(() => {
    const contains = chrome.permissions.contains;
    chrome.permissions.contains = () => {
      chrome.permissions.contains = contains;
      return new Promise((resolve) => {
        window.finishPermissionCheck = () => resolve(true);
      });
    };
  });
  try {
    await action();
    await driver
      .poll(() => driver.evaluate(() => typeof window.finishPermissionCheck))
      .toBe('function');
    await changeAccount();
  } finally {
    await driver.evaluate(() => {
      window.finishPermissionCheck?.();
      delete window.finishPermissionCheck;
    });
  }
}
