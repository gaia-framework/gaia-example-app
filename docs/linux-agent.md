# Run the Linux computer agent

Use the example app's Linux runtime to connect a workstation or service account to GAIA. The repo includes three [policy templates](../examples/linux-agent/) and a [systemd installer](../scripts/linux-agent-service.sh). The Framework [Linux agent guide](https://github.com/gaia-framework/gaia-framework/blob/HEAD/docs/docs/using-gaia/linux-agent.mdx) covers permissions, display backends and OS prerequisites.

## Run as a desktop user

1. Follow [application setup](setup.md) on the Linux host to install and build the example app. From its root, copy the desktop policy to a private file.

   ```bash
   install -d -m 700 "$HOME/.config/gaia/linux-agent"
   install -m 600 examples/linux-agent/desktop-user.json "$HOME/.config/gaia/linux-agent/my-desktop.json"
   ```

2. Edit the copy. Set `allowedRoots` and `workingDirectory` to an existing directory owned by your user. Use absolute paths. Enable only the file, shell and GUI permissions you intend to grant. File roots constrain file operations and the shell's working directory. Shell commands still have the permissions of the OS account.
3. Validate the policy. In GAIA **Connected Devices → Enroll Device**, choose **Linux computer agent**, create a WebSocket pairing code and redeem it as the same desktop user. Change `GAIA_API_BASE` if your backend runs on another computer.

   ```bash
   yarn device:validate --runtime linux --instance my-desktop
   export GAIA_API_BASE=http://localhost:3001/api/v1
   read -rsp 'Pairing code: ' PAIRING_CODE; echo
   yarn device:enroll --runtime linux --instance my-desktop --code "$PAIRING_CODE" --backend "$GAIA_API_BASE"
   unset PAIRING_CODE
   yarn device:start --runtime linux --instance my-desktop
   ```

   Check that the device is online and review the actions it advertises. Desktop actions depend on the current display session, utilities and policy.

## Run the same instance with systemd

Stop the foreground process with Ctrl+C. As the signed-in desktop user, install the user service and inspect its status.

```bash
yarn device:linux:service install --identity desktop_user --instance my-desktop
yarn device:linux:service status --identity desktop_user --instance my-desktop
journalctl --user -u gaia-linux-agent-my-desktop.service -f
```

The service reuses the policy and credential. Keep the checkout and Node executable at their installed paths. To remove the service, run `yarn device:linux:service uninstall --identity desktop_user --instance my-desktop`. To retire the credential, revoke the device in GAIA.

For unattended use, start with [dedicated-user.json](../examples/linux-agent/dedicated-user.json), set `expectedUid` to the service account's actual UID and enroll under that account. The installer accepts `--identity dedicated_user --user <service-account> --config <absolute-policy-path>` for a system service. The [privileged template](../examples/linux-agent/privileged.json) grants root-level access and requires a separately enrolled instance.
