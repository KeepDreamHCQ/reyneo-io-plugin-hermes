// 平台分发：macOS 走 LaunchAgent + Tailscale Serve（manage-macos.mjs），
// Linux 走 systemd --user + 局域网/Tailscale IP 直连 WSS（manage-linux.mjs）。
if (process.platform === 'darwin') {
  await import('./manage-macos.mjs')
} else {
  const { main } = await import('./manage-linux.mjs')
  await main(process.argv)
}
