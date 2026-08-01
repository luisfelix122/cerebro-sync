declare const __CEREBRO_GITHUB_CLIENT_ID__: string | undefined;
export const githubDeviceClientId = typeof __CEREBRO_GITHUB_CLIENT_ID__ === "string" && __CEREBRO_GITHUB_CLIENT_ID__.trim() ? __CEREBRO_GITHUB_CLIENT_ID__ : undefined;
