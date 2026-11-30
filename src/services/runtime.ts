import { desktop } from "./environment";

// Only the safe environment probe is loaded in browser preview. Native services
// are shared by API, window actions, and subscriptions once selected at startup.
export const desktopServices = desktop ? import("./desktop") : null;
