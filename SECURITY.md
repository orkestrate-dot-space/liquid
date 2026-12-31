# Security

Read this before you install an app or a plugin, or let an agent do it:

- **Apps and plugins can do anything you can do on your computer.** Liquid has no permission system. Install only what
  you trust. After `add LINK`, none of the plugin's code runs until the app's next `load` or `check`, or its first
  start if it has never run, so read it first. Adding an official plugin by its name loads it into a running app, and
  with it whatever else is waiting in its folder; `--no-load` leaves that to you. `install LINK` starts the app at once.
- **An agent that can run an app's command can change the app.** That is the point of Liquid. Every version is kept,
  with who made it and why, and `undo` takes one back. It cannot take back what the app did elsewhere, such as an
  email it sent.
- **Only your user account can reach a running app.** On Linux and Mac it listens on a socket that only your account
  can open. On Windows it listens on a local port and asks for a key, kept in your user folder unless you set
  `LIQUID_DATA` to another place. Other programs running as you can reach it too. The optional `http` and `web`
  plugins open a local port of their own, protected by a key.
- **Saved data is not encrypted.** A storage plugin can encrypt it, but copies made before a change of data format
  stay readable.
- **Prebuilt programs are trusted.** If an app comes with programs built by its maker, Liquid uses them when they
  claim to match the source beside them. It does not verify that claim.
- **What Liquid contacts by itself.** While an app runs, it checks once a day whether the repositories that the app
  and its plugins came from have something newer. It uses `git ls-remote` and, when a repository has changed, also
  makes a bare filtered clone (`git clone --bare --filter=blob:none`, without file contents) to compare commits. Some
  `liquid` commands, such as `list` and `init`, check GitHub for a newer Liquid when you type them in a terminal, at
  most once a day, with `git ls-remote`. These requests send nothing about you or your apps.
  `LIQUID_NO_UPDATE_NOTIFIER=1` turns both off. Installing, building and updating download what they need; the
  installers check the downloaded archive against `SHA256SUMS` from the same release before unpacking it.

## Reporting a vulnerability

Please email **support@orkestrate.space** with a description and steps to reproduce it. Don't open a public issue.
