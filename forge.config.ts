import { existsSync, readdirSync } from 'node:fs'
import { cp, mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import os from 'node:os'
import { MakerSquirrel } from '@electron-forge/maker-squirrel'
import { MakerZIP } from '@electron-forge/maker-zip'
import { VitePlugin } from '@electron-forge/plugin-vite'
import type { ForgeConfig } from '@electron-forge/shared-types'
import { CONFIG_DIR_NAME } from './src/shared/constants.js'

const shouldIgnorePackagedFile = (file: string) => {
  if (!file) return false

  if (file === '/node_modules') return false
  if (file.startsWith('/node_modules/')) {
    return file.startsWith('/node_modules/.')
  }

  return !file.startsWith('/.vite')
}

const config: ForgeConfig = {
  packagerConfig: {
    /* 设置打包后的应用程序图标 */
    icon: './src/renderer/assets/img/icon.ico',
    // 将窗口图标、全局 Agent 规则以及内置技能库复制到 resources 目录，供打包后的主进程读取。
    extraResource: [
      './src/renderer/assets/img/icon.ico',
      './AGENTS.md',
      './docs/skills',
    ],
    asar: {
      unpack: '**/*.node',
    },
    // Keep runtime dependencies available for Packager's production dependency pruning.
    ignore: shouldIgnorePackagedFile,
  },
  hooks: {
    postPackage: async () => {
      // 打包完成后，自动将 docs/skills 覆盖同步至用户目录下的 CONFIG_DIR_NAME/skills 文件夹中
      try {
        const userSkillsRoot = join(os.homedir(), CONFIG_DIR_NAME, 'skills')
        const docsSkillsRoot = join(process.cwd(), 'docs', 'skills')

        if (existsSync(docsSkillsRoot)) {
          await mkdir(userSkillsRoot, { recursive: true })
          const entries = readdirSync(docsSkillsRoot, { withFileTypes: true })
          for (const entry of entries) {
            if (entry.isDirectory()) {
              const srcDir = join(docsSkillsRoot, entry.name)
              const targetDir = join(userSkillsRoot, entry.name)
              // 若配置目录下已存在该技能，直接将其覆盖掉
              if (existsSync(targetDir)) {
                await rm(targetDir, { recursive: true, force: true })
              }
              await cp(srcDir, targetDir, { recursive: true })
            }
          }
          console.log(`[Forge:postPackage] 已自动将内置技能覆盖更新至 ${userSkillsRoot}`)
        }
      } catch (error) {
        console.warn('[Forge:postPackage] 覆盖同步内置技能失败:', error)
      }
    },
  },
  // ssh2 的 cpu-features 是可选原生加速模块，不参与 Electron 重编译；保留项目必需的 better-sqlite3。
  rebuildConfig: {
    onlyModules: ['better-sqlite3'],
  },
  makers: [
    new MakerSquirrel({
      authors: 'ymx',
      description: 'Desktop AI assistant application.',
      /* 设置 Windows Squirrel 安装包 setup.exe 的图标 */
      setupIcon: './src/renderer/assets/img/icon.ico',
    }),
    new MakerZIP({}, ['win32']),
  ],
  plugins: [
    new VitePlugin({
      build: [
        {
          entry: 'src/main/index.ts',
          config: 'vite.main.config.ts',
          target: 'main',
        },
        {
          entry: 'src/preload/index.ts',
          config: 'vite.preload.config.ts',
          target: 'preload',
        },
      ],
      renderer: [
        {
          name: 'main_window',
          config: 'vite.renderer.config.ts',
        },
      ],
    }),
  ],
}

export default config
