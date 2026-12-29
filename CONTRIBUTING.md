# Contributing

Thank you for helping. Reports are as useful as code: Wayclear has been measured on a single
internet connection so far, and other providers filter in other ways. Reports in Turkish are
welcome too.

## Report something

- **A site that does not open, ads that stay, or an error:**
  [open an issue](https://github.com/ehabesdev/wayclear/issues/new/choose) and fill in the form.
  Please read [When it does not help](README.md#when-it-does-not-help) first.
- **An idea or a question:** open a blank issue on the same page.
- **A security problem in Wayclear:** do not open an issue, see the [security policy](SECURITY.md).

Issues are public. The technical log contains the names of the sites on your list, and sometimes
other sites and your Windows user name. Read it before you paste it and remove what you do not
want to show. The name of your internet provider is not needed.

## Change the code

For anything bigger than a small fix, please open an issue first, so that no work is wasted.

You need Windows 10 or 11, [Node.js](https://nodejs.org) 22.12 or newer and git:

```powershell
git clone https://github.com/ehabesdev/wayclear.git
cd wayclear
npm install
npm test
npm run test:browser
```

The tests run against local servers and do not touch the Windows settings of your PC. GitHub does
not run them, so please run both commands before you send a pull request.

`npm run preview` opens the window with sample data. `npm start` runs the real program with the
list, settings and certificate of an installed Wayclear, so quit that one first.

- Every Windows setting that Wayclear changes must go back by itself, also after a crash. The code
  for this belongs in `src/main/system`, and the README lists
  [every change](README.md#what-it-changes-on-your-pc).
- The key of the certificate never leaves the PC. A page is opened only in the cases listed under
  [The certificate](README.md#the-certificate), and Wayclear contacts only what is listed under
  [Privacy](README.md#privacy). This must stay so.
- A fix or a new feature needs a test. Use made-up addresses in it, such as `site.test`, not real
  ones.
- Please ask in an issue before you add a dependency.
- The texts of the window are in `src/renderer/js/texts.js`, in English and Turkish, and a test
  fails while one of the two is missing. The README and the project page `docs/index.html` exist in
  both languages too. If you cannot write the Turkish text, say so in the pull request.
- Some examples differ between the two languages on purpose, because not every country blocks the
  same sites.
- The comments in the code are in Turkish. Yours can be in English.

Your contribution is published under the [MIT licence](LICENSE) of the project. Please follow the
[code of conduct](CODE_OF_CONDUCT.md).
