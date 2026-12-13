# 术语：extension；宿主能力用 bindExtensions 绑定

2026-12-13 · 用户拍板 · 生效

**决定**：插件统一叫 extension——通过公开接口（`ToolHooks`、`ctx`）挂到 session 上的插件；宿主提供给 extension 的能力用 `session.bindExtensions(bindings)` 绑定，参数是对象（现在只有 `ui`）；给 extension 用的 UI 接口叫 `ExtensionUI`，在 `ctx.ui` 中保持可选。

**为什么**
- 代码和文档里“插件 / hook / extension”混用，统一术语后和 pi 一致，以后的 extension runner 也顺理成章。
- 从使用方命名（绑定给 extension），读代码时能看出这些能力是给谁的；对象参数让以后加字段（如 mode）不用改签名。
- `ui` 可选让 extension 必须处理“没有界面”的情况，比空对象加 `hasUI` 更不容易漏判。

关联：[权限确认插件](../designs/2026-12-12-permission-gate.md)、[核心范围和 pi 一致](2026-12-12-core-scope-like-pi.md)。
