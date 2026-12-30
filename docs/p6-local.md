# 本机团队管理试用

适用 [P6 T01](../specs/p6-collaboration/tasks.md) 首批实现。使用独占账户和全新私有目录，只填合成名称与角色。团队资料保存在本机 SQLite，名称和角色为明文。首批只管理 Dot 和群关系，尚无聊天执行、受邀人入口、IM 或 MCP 连接。

## 初始化

在根目录使用 Node ≥ 22.19 和 PowerShell。下列示例生成独立临时实例，密钥和令牌只保存在当前进程环境。关闭终端前如需保留实例，应在仓库外安全保存原目录位置、密钥和令牌。避免将其写入日志或截图。

```powershell
npm ci --ignore-scripts --no-audit --no-fund
npm run build
$env:EVERDOT_DATA = node -e "console.log(require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(),'everdot-team-')))"
$env:EVERDOT_KEYS = node -e "const key=()=>require('node:crypto').randomBytes(32).toString('hex');console.log(JSON.stringify({active:'v1',versions:{v1:{ledger:key(),object:key()}}}))"
$env:EVERDOT_TOKEN = node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
$env:EVERDOT_MODEL = 'local'
$env:EVERDOT_PORT = '3090'
$env:EVERDOT_MODE = 'collaboration-init'
npm start
```

## 启动与核对

初始化成功退出后，在同一环境运行以下命令。重开只执行本段，使用原目录、令牌和密钥。

```powershell
$env:EVERDOT_MODE = 'collaboration'
npm start
```

打开 [本机团队页](http://127.0.0.1:3090/)，使用属主令牌登录。新建同名 Dot，按短编号区分。建两个群，分别邀请同一个 Dot。在一个群移除后重新邀请，另一个群的成员关系应保持。停用 Dot 会退出所有群，当前没有恢复入口。多窗口同时编辑如遇冲突，先刷新核对，不要盲目重复提交。

## 复现与回退

构建后运行 `node --test tests/app/team.test.mjs`，检查实例隔离、角色和群关系、旧请求重放、HTTP 来源与属主授权。关闭服务使用 Ctrl+C。旧版本仅在各自原目录重开。遇到身份、标记或版本不符时保留现场，不能删除标记、复用旧库初始化或降版覆盖。
