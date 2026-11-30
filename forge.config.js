const { FusesPlugin } = require('@electron-forge/plugin-fuses');
const { FuseV1Options, FuseVersion } = require('@electron/fuses');

module.exports = {
  packagerConfig: {
    asar: true,
    // no extension: packager picks icon.ico on Windows, icon.icns on macOS
    icon: 'img/icon',
    // macOS only: the app shows up as "John Mintal" (menu bar, Dock, Finder).
    // Windows uses package.json's "name" (JohnMintal). Saved data stays in the
    // old "milpitas-hack-3" folder either way (see the top of main.js).
    ...(process.platform === 'darwin' ? {
      name: 'John Mintal',
      appBundleId: 'com.mintcondition.johnmintal',
      appCategoryType: 'public.app-category.healthcare-fitness',
      extendInfo: {
        // shown when screen time asks to read window titles (Settings > screen time on mac)
        NSAppleEventsUsageDescription: 'John Mintal reads the title of the window you are using, so browser tabs count as work or casual screen time.',
      },
    } : {}),
  },
  rebuildConfig: {},
  makers: [
    {
      name: '@electron-forge/maker-squirrel',
      config: { setupIcon: 'img/icon.ico' },
    },
    {
      name: '@electron-forge/maker-zip',
      platforms: ['darwin'],
    },
    {
      name: '@electron-forge/maker-deb',
      config: {},
    },
    {
      name: '@electron-forge/maker-rpm',
      config: {},
    },
  ],
  plugins: [
    {
      name: '@electron-forge/plugin-auto-unpack-natives',
      config: {},
    },
    // Fuses are used to enable/disable various Electron functionality
    // at package time, before code signing the application
    new FusesPlugin({
      version: FuseVersion.V1,
      [FuseV1Options.RunAsNode]: false,
      [FuseV1Options.EnableCookieEncryption]: true,
      [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
      [FuseV1Options.EnableNodeCliInspectArguments]: false,
      [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
      [FuseV1Options.OnlyLoadAppFromAsar]: true,
    }),
  ],
};
