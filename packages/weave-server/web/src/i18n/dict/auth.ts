/** 认证词条：登录页与退出按钮（改密只在 CLI，不在此）。 */
export const authZh = {
  'auth.title': 'weave 控制台',
  'auth.passwordPlaceholder': '登录密码',
  'auth.login': '登录',
  'auth.wrongPassword': '密码错误',
  'auth.logout': '退出登录',
  'auth.logoutConfirmTitle': '确认退出登录？',
  'auth.logoutConfirmMessage': '退出后需要重新输入密码登录。',
  'auth.hint': '初始密码见本机 `weave dashboard` 输出；改密用 `weave chpass <新密码>`（本机执行）。',
  'auth.certDownload': '下载 HTTPS 证书',
  'auth.certDownloadFailed': '证书下载失败，请重试',
  'auth.certHint': '访问本机请用局域网地址；下载后按系统提示装成受信任的 CA。',
  'auth.certInstallCmd': '或复制命令安装（直进「受信任的根证书颁发机构」）：',
  'auth.certGuideWin':
    '双击下载的证书 →「安装证书」→ 当前用户 → 存储位置选「将所有的证书都放入下列存储」→ 浏览选「受信任的根证书颁发机构」——不要用「自动选择」，它会落进中间证书颁发机构档而失效。',
  'auth.certGuideMac': '双击证书加入「登录」钥匙串，再在「钥匙串访问」中双击它 →「信任」→ 设为「始终信任」。',
  'auth.certGuideLinux': '按发行版把证书放进 CA 目录（命令见下）后重启浏览器。',
  'auth.certGuideMobile': '在系统设置中安装该证书：Android 选「CA 证书」；iOS 装描述文件后还须到「证书信任设置」手动开启。',
};

export const authEn: Record<keyof typeof authZh, string> = {
  'auth.title': 'weave console',
  'auth.passwordPlaceholder': 'Login password',
  'auth.login': 'Log in',
  'auth.wrongPassword': 'Wrong password',
  'auth.logout': 'Log out',
  'auth.logoutConfirmTitle': 'Log out?',
  'auth.logoutConfirmMessage': 'You will need to enter the password again to log back in.',
  'auth.hint':
    'The initial password is printed by `weave dashboard` on this machine; change it with `weave chpass <new password>`.',
  'auth.certDownload': 'Download HTTPS certificate',
  'auth.certDownloadFailed': 'Certificate download failed, please retry',
  'auth.certHint': 'Use the LAN address to reach this host; install the file as a trusted CA.',
  'auth.certInstallCmd': 'Or install via command (straight to Trusted Root):',
  'auth.certGuideWin':
    'Double-click the downloaded certificate → Install Certificate → Current User → "Place all certificates in the following store" → browse to "Trusted Root Certification Authorities". Do NOT use automatic store selection — it files the CA under Intermediate authorities, where it does nothing.',
  'auth.certGuideMac':
    'Double-click to add it to the login keychain, then in Keychain Access double-click it → Trust → "Always Trust".',
  'auth.certGuideLinux':
    'Place the certificate in your distribution\'s CA directory (command below) and restart the browser.',
  'auth.certGuideMobile':
    'Install via system settings: Android choose "CA certificate"; iOS install the profile, then enable it under Certificate Trust Settings.',
};
