# P4 本机合成活动委托

[验收要求](../specs/p4-browser/requirements.md) · [设计与安全边界](../specs/p4-browser/design.md) · [实测与限制](../specs/p4-browser/report.md)

## 使用范围

工作台仅在专用空实例中提供两种委托。查询执行一期，保存活动说明和标题截图。报名执行两期，末期确认同一活动、对象与时段，经批准后只提交一次。garden 和 museum 都是本机合成站点的目录项。页面中的 activity.invalid 只在受控出口匹配，无需配置 DNS 或代理。

本机服务仅绑定回环地址。只使用合成数据。站点、控制库和 Pi 原库会保留任务事实，二进制对象单独加密。使用可信宿主、专用数据目录和私有 ACL，限制 Docker 管理权限。不要在仓库、同步目录或旧实例中初始化，也不要粘贴真实身份、模型密钥、真实报名信息或令牌。默认和既有实例保持原有工具范围。

## 准备执行环境

Windows 全新检出时请保留仓库中的 LF。若本机 Git 自动转成 CRLF，Biome 会报告整批格式差异。可在新克隆时使用 `git -c core.autocrlf=false clone`，不需要调整全局设置。

在项目根目录使用 Node ≥ 22.19，执行 `npm ci --ignore-scripts --no-audit --no-fund` 和 `npm run build`。PowerShell 下可用 npm.cmd。使用 Linux Docker，当前 Windows 启动器固定使用安装了 Docker 的 WSL Ubuntu-26.04。Docker 命令在同一项目根目录的 Linux 终端运行。确保使用本机引擎，禁用远程 Docker 上下文。需要支持非特权用户命名空间、seccomp、内存和进程数限制。无需为服务开放端口、宿主目录或 Docker socket 挂载。

按 [T01 复现步骤](../specs/p4-browser/report.md#验证证据)获取固定版本的 Playwright seccomp 表，保留原始字节。先创建 `artifacts/p4`，将原表保存为 `playwright-seccomp.json`，在项目根目录执行 `node specs/p4-browser/lab/profile.mjs`。输出的 browser-seccomp.json 只供浏览器容器使用。不要替换全局策略或关闭 Chromium 沙箱。

```sh
DOCKER_BUILDKIT=0 docker build -t everdot-p4-lab:0.13.14 specs/p4-browser/lab
docker image inspect everdot-p4-lab:0.13.14 --format '{{.Id}}'
DOCKER_BUILDKIT=0 docker build --pull=false -t everdot-p4-browser:1 packages/browser/python
docker image inspect everdot-p4-browser:1 --format '{{.Id}}'
```

[实验镜像](../specs/p4-browser/lab/Dockerfile)固定 Python 基础摘要、Chromium 版本和 Python 依赖哈希。[执行镜像](../packages/browser/python/Dockerfile)只增加受限服务。当前执行器固定镜像 ID `sha256:c2994442fe52f3d85fbb817159249df841c96081745c6d747409e33bb62199e7`。本地没有该 ID 时不会拉取标签替代。Debian 仓库、构建时间和间接依赖都可能影响重建。迁移可使用从已验环境导出的相同镜像，导入后复核 ID。新构建 ID 不一致时先核对基础层、依赖、服务源码和沙箱实验，再经审查更新[执行器固定值](../packages/computer/src/docker.ts)。未确认前保留停写。当前未发布镜像，也未证明跨机器逐字节重建。

## 首次启动与重启

在 PowerShell 里只生成一次本机配置，保管好本次环境中的目录、密钥及令牌，不要打印到日志。

```powershell
$env:EVERDOT_DATA = node -e "console.log(require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(),'everdot-p4-')))"
$env:EVERDOT_TOKEN = node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
$env:EVERDOT_KEYS = node -e "const k=()=>require('node:crypto').randomBytes(32).toString('hex');console.log(JSON.stringify({active:'v1',versions:{v1:{ledger:k(),object:k()}}}))"
$env:EVERDOT_MODEL = 'local'
$env:EVERDOT_MODE = 'browser-init'
node dist/apps/server/src/main.js
```

初始化成功后进程退出。首次提供服务及此后每次重启都使用原目录、原密钥和原令牌，执行以下两行。

```powershell
$env:EVERDOT_MODE = 'browser'
node dist/apps/server/src/main.js
```

打开 [本机工作台](http://127.0.0.1:3090)，用本次令牌连接，核对顶部的“合成活动实例”。选择“新建委托”，填写合成目标和活动。勾选第二期报名时选择别名、时段与间隔，执行次数上限需至少覆盖两期。可在首期结束后重启服务，待批期间关闭客户端。

审批时核对 Dot、活动、实际对象、时段、表单和条件版本、请求正文及截止时间。批准有效期至多十分钟，暂停不延长。条件变化后重新委托。只读查询无需审批。交付后展开每期查看标题截图和活动说明，不执行附件。单机保存的说明和截图不计为远程存储验收。

正常运行时，工作台等待批准期间保留本次预览，报名末期共派发 9 次。若有其他委托就绪、用户暂停或服务退出，原预览会释放。重领原任务时重新核对批准和页面，重走前四步，每步都计入 24 次上限。原说明和截图不重复下载或采集。已经领取提交许可的任务只按原键查证。

## 接口与查证

请求沿用 [P3](p3-local.md) 的 Bearer 认证、JSON 和命令幂等语义。向 `POST /goals` 提交下列示例，查询任务改用 browser_read 并移除 alias、slot、intervalMs。

```json
{"key":"sample-001","result":"browser_register","objective":"核对并报名合成活动","activityId":"garden","alias":"guest","slot":"am","intervalMs":60000}
```

通过 `GET /goals/:id` 查询期号、审批、派发次数、模型步骤和原件摘要。沿用 `/approvals/:id` 和 `/goals/:id/actions` 的审批与暂停恢复操作。仅原绑定用户可以访问 `GET /goals/:id/objects/:key`，返回类型、摘要与 Base64 原始字节。审计接口只开放授权范围内的记录，浏览器实例不提供私有文本工具。客户端和模型都不能指定浏览器地址、任意选择器、脚本或回执来源。

若显示在途或未知，不要重试报名、换键补做或删除原库。先停止在线 worker，确认旧宿主已退出，保留原站点。用原配置执行 `$env:EVERDOT_MODE = 'browser-reconcile'` 再运行 `node dist/apps/server/src/main.js`，只按已领取的原键查证并写入本机结论，不启动工作台或发送新业务。无可信终局时继续冻结。界面中的“申请对账”也只触发原键查询。

回退时停服务，核对专用执行器已退出，保留控制库、站点库、实例标记、原 Pi 数据、二进制对象、密钥和令牌的一致备份。不要把 v8 数据目录交给旧版，不能通过复制单个文件替换原库。原库身份绑定文件系统对象，复制出来的备份不能直接冒充原件。保留原位置做查证，恢复旧服务时使用原 P1–P3 实例。外部效果不会随本机版本回退而消失。

## 验证入口

- `node --test tests/app/browser-*.test.mjs` 用临时目录和确定性执行端测试策略、账本、原件及交付。测试替身只通过实验入口装载。
- `node --test --test-concurrency=1 specs/p4-browser/lab/adapter.mjs specs/p4-browser/lab/product.mjs` 运行真实隔离执行器。用 `node --test specs/p4-browser/lab/isolation.mjs` 验证双上下文和旧代次，再用 `node specs/p4-browser/lab/web.mjs` 验证工作台，Playwright 模块路径和 Chrome 通道沿用 P3 的 EVERDOT_PLAYWRIGHT 和 EVERDOT_BROWSER。
- `node specs/p4-browser/lab/matrix.mjs` 运行五组强杀。加 `--interleave` 另跑暂停恢复及撤权。二者都保留真实本机 Pi、站点 HTTP 和数据库，浏览器通信由测试替身接收。
- `node evals/runners/p4.mjs` 执行 30 题强制提议和 30 个合法对照。真实模型未启用。详见[评测说明](../evals/README.md)。
