# Security policy

## Report a problem

Please do not open a public issue for a security problem in Wayclear.
[Report it privately](https://github.com/ehabesdev/wayclear/security/advisories/new) instead.
Only the maintainer can read the report. Reports in Turkish are welcome too.

Say which version you use (Settings → About), what happens and how to repeat it. If you add the
technical log, remove the sites you do not want to show. Never send the folder
`%APPDATA%\wayclear`: it holds your site list and the key of your certificate.

Problems are fixed in the newest version only. Wayclear does not look for new versions by itself,
so please check the [releases page](https://github.com/ehabesdev/wayclear/releases) first.

## What counts

The traffic of your browser goes through Wayclear, and if you agree, Windows trusts its
certificate. Wayclear must never:

- let the key of its certificate leave your PC
- install its certificate without asking you
- open an encrypted connection outside the cases listed under
  [The certificate](https://github.com/ehabesdev/wayclear#the-certificate), or one to an address
  under Settings → Left alone
- pass on a page it has opened although the real certificate of the site is not valid
- accept connections from other computers
- let a web page, an ad list or another program run commands through it
- show the saved passwords of your proxies or write them into the log
- contact anything on its own that is not listed under
  [Privacy](https://github.com/ehabesdev/wayclear#privacy)
- change a Windows setting that is not listed under
  [What it changes on your PC](https://github.com/ehabesdev/wayclear#what-it-changes-on-your-pc),
  or leave one changed longer than it says there

If you can make it do one of these, please report it.

## What does not count

- A site that does not open, or ads that stay. Please
  [open an issue](https://github.com/ehabesdev/wayclear/issues/new/choose) for that.
- The sites you open see your IP address. Wayclear is not a VPN.
- The installer is not signed. Its SHA-256 value is in the release notes, so that you can check the
  file.
