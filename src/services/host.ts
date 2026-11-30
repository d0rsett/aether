import type { WindowHost } from "./contracts";
import { desktopServices } from "./runtime";
const services = desktopServices;

export const windowHost: WindowHost | null = services
  ? {
      minimize: () =>
        services.then(({ desktopWindow }) => desktopWindow.minimize()),
      toggleMaximize: () =>
        services.then(({ desktopWindow }) => desktopWindow.toggleMaximize()),
      isMaximized: () =>
        services.then(({ desktopWindow }) => desktopWindow.isMaximized()),
      close: () => services.then(({ desktopWindow }) => desktopWindow.close()),
      destroy: () =>
        services.then(({ desktopWindow }) => desktopWindow.destroy()),
      onResized: (callback) =>
        services.then(({ desktopWindow }) => desktopWindow.onResized(callback)),
      onCloseRequested: (callback) =>
        services.then(({ desktopWindow }) =>
          desktopWindow.onCloseRequested(callback),
        ),
    }
  : null;
