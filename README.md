<div align="center">

<img src="assets/logo.svg" width="104" alt="">

# Wayclear

**Opens the sites your internet provider blocks.<br>Removes ads on the sites you choose.**

For Windows 10 and 11. Free, open source, no account.

[**Download**](https://github.com/ehabesdev/wayclear/releases/latest) &nbsp;·&nbsp; [Project page](https://ehabesdev.github.io/wayclear/) &nbsp;·&nbsp; [Türkçe](README.tr.md)

<a href="https://hits.sh/github.com/ehabesdev/wayclear/"><img alt="Views of this page" src="https://hits.sh/github.com/ehabesdev/wayclear.svg?label=views&amp;color=1f7480"></a>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/img/sites-dark.png">
  <img src="docs/img/sites-light.png" width="860" alt="The Wayclear window with sample data. Each site on the list has a sentence next to it that says whether it works.">
</picture>

</div>

Paste the address of a site that does not open, or pick a ready-made entry such as Instagram or X (Twitter). Wayclear finds a way past the block on its own and then tells you whether the site really works. Where you ask for it, it also removes the ads.

It is not a VPN. Your traffic goes straight to the site and not through a server abroad. That means no account and no data limit, but also that the site still sees your IP address.

## What it does

- **Gets past blocks.** Many providers read the name of a site in the first message of a connection and cut the connection if the name is on their list. Wayclear sends this message in pieces, so the filter cannot make out the name. It knows five ways of doing this, tries them until one works and remembers the result for each network. Addresses are looked up over an encrypted connection, so the answer cannot be replaced on the way.
- **Removes ads.** Banners, pop-up windows, invisible layers that open a window when you click, and ads in embedded video players. The rules come from the lists of uBlock Origin, EasyList and AdGuard and are kept up to date.
- **Says what is wrong.** When a site does not open, you see the reason: it has moved, its server is down, or it does not accept visitors from your country. If it has moved, one click takes over the new address. If the new name is nearly the same as the old one, Wayclear adds it to your list right away.
- **Leaves the rest alone.** A site that is not on your list is passed on as it is, with its own certificate. Wayclear cannot see what is in it.
- **Takes a break.** If a page does not get along with Wayclear, **Pause 5 min** turns it off and, five minutes later, on again. If **All programs** is on, Windows asks for permission again at that point.

## Tested

Measured on 29 December 2026 on a single internet connection in Turkey. The pages were tested in Microsoft Edge:

| Page or program | Without Wayclear | With Wayclear |
| --- | --- | --- |
| A blocked chat site | does not open | opens |
| A blocked game site | does not open | opens |
| The Windows program of the chat site | stays on its update window | updates itself and opens, with **All programs** on |
| adblock-tester.com | 38 of 100 points | 96 of 100 points |
| canyoublockit.com, standard test | 8 ads, 2 windows opened by clicks | none |
| canyoublockit.com, extreme test | 6 ad frames, 1 window opened by a click | none |
| A large news site | 303 requests, 4.9 s | 129 requests, 3.3 s |

Firefox gives the same results on the ad test pages. Other lines are filtered in other ways, so [reports from your line](https://github.com/ehabesdev/wayclear/issues/new/choose) are welcome.

## Installation

1. Download the installer (`Wayclear-Setup-….exe`) from the [latest release](https://github.com/ehabesdev/wayclear/releases/latest) and run it. It is installed for your Windows account only and needs no administrator permission.
2. Pick a ready-made entry such as Instagram, or paste the address of a site and press **Add**. With the first site, Wayclear turns itself on.
3. If a site opens but its own program does not, switch on **Cover all programs** under Settings → **All programs**. Windows asks for administrator permission each time Wayclear is turned on.
4. To remove ads on a site, open its row and switch on **Remove ads**. The first time, Wayclear asks you to install its certificate, and Windows asks you to confirm.

> [!NOTE]
> The installer is not signed, so Windows may show a blue SmartScreen warning. **More info** and then **Run anyway** continues. Download the file only from this page, and compare the output of `Get-FileHash .\Wayclear-Setup-*.exe` with the SHA-256 value in the release notes.

Up to version 0.1, Wayclear was called Geçit. It takes over the list of the old program at the first start. Quit Geçit before you turn Wayclear on.

## What it changes on your PC

| What | When | How it goes back |
| --- | --- | --- |
| The Windows proxy setting "Use setup script" | While Wayclear is on | By itself, when you turn Wayclear off, quit it or uninstall it |
| The certificate "Wayclear Local Root CA" in your Windows account | Only after you agree, for removing ads | Settings → Certificate → Remove, or by uninstalling |
| The DNS server of your network adapter, a firewall rule for HTTP/3, and a scheduled task that undoes both | Only with "All programs", which is off by default and asks for administrator permission | By itself, when you turn Wayclear off or when Windows starts again |
| The folder `%APPDATA%\wayclear` with your list, the settings and a log | Always | The uninstaller asks whether to delete it |

If the PC is switched off or loses power while Wayclear is on, Windows gets its DNS server back when it starts, and Wayclear puts the proxy setting back the next time you open it. Until then your browser connects directly. To do it by hand, open Windows Settings → Network & internet → Proxy and switch off **Use setup script**, and set the DNS server of the adapter back to automatic.

## What happens to a connection

| The site is | Wayclear |
| --- | --- |
| on your list, with **Get past the block** | sends the first message in pieces. The content stays encrypted and unread. |
| on your list, with **Remove ads** | opens the page on your PC, removes the ads and passes it on to the browser. |
| not on your list | passes the connection on unread. If connections are cut or held back on the way, the ways past a block are used here as well. You can switch this off. |

Browsers and most programs find Wayclear through the Windows proxy setting. For programs that ignore it there is Settings → **All programs**: Wayclear then answers address lookups itself, and for a site that is cut on your line it names an address on your own PC (127.87.65.89). The connection of the program arrives there and takes the same way past the block, with the certificate of the site itself.

### The certificate

A page is encrypted between the site and your browser. To take ads out of it, Wayclear has to open the page on your PC and pass it on with a certificate of its own, which Windows trusts only after you agree. Opening blocked sites does not need it.

- It is created on your PC and is different on every PC. Its key is encrypted with your Windows account and never leaves the PC.
- It is used only for sites on your list with ad removal switched on, for the video players embedded in them, and for ad servers while such a page is open.
- Wayclear checks the real certificate of the site first. If it is not valid, you get a warning and not the page.
- Addresses under Settings → **Left alone** are never opened, whatever else is set. Banks belong there.

If you only want fewer ads in one browser, an extension such as [uBlock Origin](https://github.com/gorhill/uBlock) does that without a certificate.

## When it does not help

| What you notice | Why | What you can do |
| --- | --- | --- |
| The site opens, but voice calls or a game do not connect | They use UDP, which does not pass through Wayclear | This needs a VPN |
| The site opens in the browser, but its program does not open, or stays on its update window | The program ignores the Windows proxy setting | Switch on Settings → **All programs**. A program with a proxy setting of its own can also use SOCKS5 `127.0.0.1`, port `1080` |
| A site stays on "No answer" | The address of its server is blocked completely | Add a proxy of your own in Settings → Your proxies and choose it under "Advanced" of the site |
| Nothing goes through Wayclear any more | A VPN or a security program has taken over the proxy setting | Press **Take it back** in Wayclear, or quit the other program |
| A few ads stay | The lists do not know them yet | Hide them under "Advanced" of the site |
| A blocked site does not open with any of the five ways | The filter on your line works differently | [Open an issue](https://github.com/ehabesdev/wayclear/issues) with the technical log from the Activity page |

## Privacy

There is no account, no telemetry and no server of ours. On its own, Wayclear contacts only

- the address lookup service you choose: Cloudflare, and Google if Cloudflare does not answer,
- the publishers of the ad lists,
- the sites on your list, every six hours, to notice when one has moved. This can be switched off.

The log stays on your PC and is deleted after 14 days. Wayclear does not look for new versions by itself; they appear on the [releases page](https://github.com/ehabesdev/wayclear/releases).

## Building it yourself

You need [Node.js](https://nodejs.org) 22.12 or newer and Windows 10 or 11.

```powershell
git clone https://github.com/ehabesdev/wayclear.git
cd wayclear
npm install
npm start
```

| Command | What it does |
| --- | --- |
| `npm run preview` | Opens the window with sample data, without touching Windows |
| `npm test` | Tests the engine |
| `npm run test:browser` | Tests ad removal in a real browser, and the window |
| `npm run dist` | Builds the installer in `dist` |

There are 182 automatic tests. They run against local servers and in a real Chromium, and they do not touch the Windows settings of the PC they run on.

| Folder | Contents |
| --- | --- |
| `src/main/proxy` | The local proxy: ways past a block, certificates, page cleaning |
| `src/main/rules` | Filter lists, ready-made entries, time rules |
| `src/main/dns`, `src/main/net` | Encrypted address lookup, checks of the sites |
| `src/main/system` | Everything that changes a Windows setting |
| `src/renderer` | The window |

The comments in the code are in Turkish.

## Licence

[MIT](LICENSE). Ad removal uses [Ghostery's adblocker](https://github.com/ghostery/adblocker) (MPL 2.0), the typeface is [Schibsted Grotesk](https://github.com/schibsted/schibsted-grotesk) (OFL), and the window runs on [Electron](https://www.electronjs.org). The ad lists belong to their authors. They are not part of this repository; the program downloads them.

You are responsible for using Wayclear within the laws of your country.
