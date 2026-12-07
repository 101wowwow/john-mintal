# John Mintal

its time for john's true potential.

John Mintal is a little pixel-art desktop buddy for your mental health. He keeps an eye on how much time you spend on screens, checks in on how you're feeling, and nudges you when it looks like you're burning out.

## What it does

- **Screen time:** counts how long you spend on work apps vs. casual apps and sites, and compares that to daily targets you set.
- **Daily check-in:** a quick survey about mood, stress, sleep and confidence.
- **Stats:** charts of your check-ins and screen time, plus a burnout read from John.
- **Schedule:** a task board with labels and due dates, a calendar view (drag a task to another day to reschedule it), and a pop-out timer for each task.
- **Music:** play your playlists from YouTube Music, SoundCloud or Spotify without leaving the app, with shuffle and repeat, plus a music recap of your top songs, artists and minutes.
- **Desktop John:** a little John hangs out on top of your other windows. Drag him anywhere, throw him and watch him bounce off the screen edges, poke him to hear how your day's going, or double-click him to open the app. He checks in on his own now and then, more often when you seem stressed. In **Settings → desktop john** you can hide him or turn off his dialogue, bouncing or floating.
- **John's closet:** unlock hats for John by keeping up your daily streak and check-ins, and retro window borders by throwing desktop John into the edge of your screen (100 throws for dial-up, 200 for y2k). You can also switch the home page title to pixel art.
- **Starts with your computer:** John opens on his own when you turn your computer on, with the main window tucked in the taskbar. Turn it off in **Settings → start with your computer**.

---

## Download

Go to **[Releases](../../releases/latest)** and download the file for your computer:

| Computer | File |
| --- | --- |
| Windows | `John-Mintal-Windows-Setup.exe` |
| Mac with Apple Silicon (M1, M2, M3, M4…) | `John-Mintal-mac-apple-silicon.zip` |
| Mac with Intel | `John-Mintal-mac-intel.zip` |

Not sure which Mac you have? Apple menu  → **About This Mac**. "Chip: Apple M…" means Apple Silicon, and "Processor: Intel…" means Intel.

## Install on Windows

1. Run **John-Mintal-Windows-Setup.exe**.
2. If Windows shows **"Windows protected your PC"**, click **More info → Run anyway**. This appears because the app isn't signed with a paid certificate.
3. It installs and opens John Mintal automatically, and adds shortcuts to the Start menu and desktop (named **JohnMintal**).

**Updating from version 1.2 or older?** Those were installed as **milpitas-hack-3**. Install the new version, then uninstall the old one: Settings → Apps → Installed apps → **milpitas-hack-3** → Uninstall. Your check-ins, streak and hats carry over.

**To uninstall:** Settings → Apps → Installed apps → **JohnMintal** → Uninstall.

## Install on Mac

1. Open the downloaded zip. Safari usually unzips it for you into **John Mintal**.
2. Drag **John Mintal** into your **Applications** folder.
3. Open it. macOS will say Apple can't verify it, so click **Done**.
4. Open **System Settings → Privacy & Security**, scroll to the bottom, and click **Open Anyway** next to John Mintal. Confirm with your password or Touch ID.

After that, it opens normally every time.

- **On macOS 14 (Sonoma) or older:** you can right-click the app → **Open** → **Open** instead of step 4.
- **If it says "John Mintal is damaged and can't be opened":** the app is fine; macOS is being strict about downloaded apps. Open **Terminal**, paste this, and press Enter:

  ```
  xattr -cr "/Applications/John Mintal.app"
  ```

  Then open the app again.

**Optional: browser tab tracking.** To have screen time tell a YouTube tab (casual) apart from a Google Docs tab (work), go to John Mintal's **Settings → screen time on mac → allow**. Then turn on John Mintal under **System Settings → Privacy & Security → Accessibility**.

**To uninstall:** drag John Mintal from Applications to the Trash.

## Music accounts

Sign in from **Settings → music accounts**, then use **import from accounts** on the Music page to bring in your playlists. You can also paste any playlist link.

- **YouTube Music** and **SoundCloud:** sign in and play right inside the app.
- **Spotify:** John acts as a remote for the Spotify app. It needs Spotify Premium and a free Spotify developer app, and Settings walks you through setting that up.

---

## For developers

You need [Node.js](https://nodejs.org) (LTS).

```
npm install
npm start          # run the app
npm run make       # build an installer for this computer into out/make/
```

A Mac build has to be made on a Mac: `npm run make -- --arch=arm64` or `--arch=x64`.

### Releasing

GitHub Actions ([.github/workflows/build.yml](.github/workflows/build.yml)) builds the Windows installer and both Mac zips on GitHub's computers. To publish a release:

1. Bump `"version"` in `package.json`.
2. Rewrite `RELEASE_NOTES.md` with what's new. It goes at the top of the release page, above the download instructions.
3. Commit both, then tag the commit and push the tag:
   ```
   git tag v1.5.3
   git push origin v1.5.3
   ```
4. In about 10 minutes the release appears under Releases with all three downloads attached.

For a test build without a release, go to **Actions → Build John Mintal → Run workflow**. The files appear under **Artifacts** on that run.

### Where things are

| File | What it is |
| --- | --- |
| `john-dialogue.txt` | Everything John says. Edit lines here; no code changes needed. |
| `main.js` | Main process: windows, sizes, desktop John (`buddy.html`) and his speech bubble (`bubble.html`), timers. |
| `tracker.js` | Screen-time tracking (Windows and Mac). |
| `music-player.js`, `spotify.js` | Music playback and account sign-in. |
| `common.js` | Helpers shared by every page (dates, storage, hats, dialogue). |
| `theme.css` | Shared look: colors, fonts, buttons, wood frame. |
| `*.html` + matching `*.js` | One page each: home, check-in, stats, schedule, timer, music, closet (`store.html`), settings. |
| `img/`, `fonts/`, `vendor/` | Pixel art and icons, fonts, Chart.js. |

---

## Credits

Made by David Hsieh.

- Fonts: [Pixelify Sans](https://fonts.google.com/specimen/Pixelify+Sans) and [Silkscreen](https://fonts.google.com/specimen/Silkscreen), under the SIL Open Font License (`fonts/OFL-LICENSE.txt`).
- Charts: [Chart.js](https://www.chartjs.org), under the MIT License (`vendor/chart.js.LICENSE.md`).
