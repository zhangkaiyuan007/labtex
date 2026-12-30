---
name: labtex-ui
description: 在 labtex 的 packages/web 中新增、修改或评审页面、组件样式、响应式分栏和设计变量时使用。按项目现有规范实现，并在浏览器中验证布局与操作。
---

# labtex 前端布局

从仓库根目录开始。改页面前先读 `docs/DESIGN.md` §2.0、目标页面的 §2 子节，以及涉及的 §4 组件和 §6 交互约定。用 `packages/web/src/app/router.tsx` 定位路由。确认当前任务是查找、阅读、写作还是讨论，先在浏览器复现影响该任务的问题。

- 沿用 `packages/web/src/app/ui/` 的控件与 `app/styles/tokens.css` 的语义变量。改共享变量时同步设计文档 §3.8 对应尺寸和 §3.11 完整 CSS 代码块，后者有逐字校验。
- 按当前窗格的可用宽度排布内容。频道与工作区的断点名称不同，分别查看 `features/channels/ui/hooks.ts` 和 `features/projects/hooks.ts`。检查侧栏收起后的入口、长标题与操作按钮、焦点顺序和窄屏的返回路径。
- 在实际页面检查改动前后的效果。覆盖受影响的断点两侧、长中英文名称和亮暗主题。多栏页还要拖动分隔条或展开讨论栏。对可复现的遮挡、溢出或入口丢失，优先补充可见性、点击或元素位置断言。

从根目录按改动范围选用以下检查。Playwright 使用独立测试服务和模拟编译，可在新测试中用 `e2e/harness/data.ts` 的 `seedProject` 准备论文。需要逐屏检查时给相关命令加 `--headed --debug`。

```bash
npm run typecheck
npm test -- --project web
npm run e2e -- e2e/projects/layout.spec.ts e2e/channels/mobile.spec.ts e2e/compile/layout.spec.ts
```

说明修复的具体问题、实测尺寸和未覆盖的环境。仅做评审时，给出复现路径和证据。
