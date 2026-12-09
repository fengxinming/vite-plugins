import type { OxfmtConfig } from 'oxfmt';
import type { OxlintConfig } from 'oxlint';
import { defineConfig } from 'vite-plus';

// lint / fmt 的真实配置放在 .oxlintrc.json 和 .oxfmtrc.json：
// 编辑器里的 Oxc 插件只认这两个文件，vp lint / vp fmt / vp check 读下面的块。
// 两边共用同一份 JSON，避免规则漂移。
import fmtJson from './.oxfmtrc.json' with { type: 'json' };
import lintJson from './.oxlintrc.json' with { type: 'json' };

// JSON 导入会把 "error" / "warn" 推断成 string，这里收敛回官方类型
const fmtConfig = fmtJson as unknown as OxfmtConfig;
const lintConfig = lintJson as unknown as OxlintConfig;

export default defineConfig({
  fmt: fmtConfig,

  check: {
    // 仓库还没整体用 oxfmt 格式化过，一次性格式化 diff 太大。
    // 配置留着，需要时显式跑 `vp fmt`。
    fmt: false,
    lint: true,
  },

  lint: lintConfig,

  // 由 .husky/pre-commit 调 `vp staged`
  staged: {
    '*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}': 'vp lint --fix',
  },
});
