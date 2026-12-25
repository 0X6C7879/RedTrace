/** Only session-scoped task features belong here; never kernels or global services. */
export const TASK_PLUGINS = [{
  id: 'redtrace-reverse', label: 'Reverse Engineering',
  modulePath: 'packages/redtrace-dsh/lib/reverse.js',
  skillsDir: 'plugins/reverse/skills',
  description: '按需逆向 ELF/PE、APK、JS、托管代码与固件',
  intro: '默认开启，按需加载官方 LeanREA Skill，通过 DSH 原生 Shell 使用本地工具；不注册额外工具，不常驻注入正文。管理器停止禁用此 Skill，不取消 Step。',
}] as const
