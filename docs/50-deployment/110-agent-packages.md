# 智能体包交付与签名

## 当前边界

RUYIN 安装包不捆绑业务智能体。产品通过 `.ruyinpkg` 独立安装及更新。
运行环境生产模式必须同时验证发布者签名和 Registry 副署。
公钥由宿主提供，包内携带的公钥不能成为信任来源。

`ruyin pack` 生成未签名包，便于构建及检查。正式交付还需要权威发布者密钥、
Registry 密钥、宿主公钥分发和包下载通道。目前尚未确认正式密钥保管位置、
宿主受管公钥来源及真实可发行包，不能把工具完成标为正式交付完成。

## 构建后签名：发布者、平台副署、装包分开

本流程沿用 ADR-028 的“稳定宿主、独立智能体包”边界和宿主现有的
`ruyinpkg-registry-ed25519-v1` 双签格式。开发前登记位于
[RY-001 §07 原件批注](https://claude.ai/artifact/GHpwAyo9mKaC9rJdzKmS82)，2026-12-14，平台 #274。
不新增运行时接口或常驻 Registry。旧的同进程双私钥命令已移除，不能继续传 `--registry-key`
给 Ruyin 脚本。

先在 CI 构建 Ruyin 工作区。发布者签名环境只持发布者私钥：

```powershell
node scripts/release/sign-agent-package.mjs prepare `
  --input <unsigned.ruyinpkg> --output <new-review-directory> `
  --publisher-key <publisher-private.pem> `
  --trust <public-trust.json> --runtime-version <target-runtime-version>
```

先运行实际宿主预检，检查完整性、契约、版本要求、UI 和禁止的原生代码。
发布者必须与 manifest 及受管公钥匹配，发布者与 Registry 公钥必须不同。
成功后新目录仅含原样 `CHECKSUMS`、`publisher.sig` 和 `review.json`。
摘要包含完整输入包 SHA256/大小、CHECKSUMS SHA256、产品/版本/发布者、目标运行时和两方公钥指纹。
`review.json` 是离线审核清单，不是新签名协议，也不自行提供可信来源证明。
输出目录必须不存在；文件系统失败留下的不完整目录不可作为有效审核材料，应换新目录重新准备。

将审核材料、同一未签包及经独立核准的公开信任材料交给平台的隔离签名环境。
平台审核者核实来源、产品、内容、摘要和发布者后，用现有平台工具副署：

```powershell
node <platform-repository>/scripts/registry/countersign.mjs `
  --checksums <new-review-directory>/CHECKSUMS `
  --publisher <approved-manifest-publisher> `
  --publisher-signature <new-review-directory>/publisher.sig `
  --trust <public-trust.json> --registry-key <registry-private.pem> `
  --sha256 <explicitly-approved-CHECKSUMS-sha256> --out <new-SIGNATURE-file>
```

该命令在平台仓执行，只持 Registry 私钥和发布者公钥，先验证发布者签名再副署。
它不会检查完整包或替代人工来源审核；`--sha256` 必须来自本次明确批准的 CHECKSUMS 摘要。
不把收到的包内公钥、请求者提供的任意信任文件或未经审核的清单当成信任权威。
返回的 `SIGNATURE` 是宿主已经支持的 JSON 封套，不把 Registry 私钥传回发布者或装包环境。

装包环境不持任何私钥，只消费审核材料、原包、平台封套和同一公开信任：

```powershell
node scripts/release/sign-agent-package.mjs assemble `
  --input <unsigned.ruyinpkg> --output <new-signed.ruyinpkg> `
  --prepared <new-review-directory> --signature <new-SIGNATURE-file> `
  --trust <public-trust.json> --runtime-version <target-runtime-version>
```

装包重新核对整个输入包、原 CHECKSUMS、目标运行时、公钥指纹和发布者签名，
封套必须属于同一发布者和同一签名；最终由实际宿主强制验证双方签名及全部预检。
仅新增 `SIGNATURE`，原包内各条目及平台封套字节保持不变；ZIP 容器重新组装，
已签包摘要和大小以装包结果为准。已有签名、已有输出或输入输出相同均拒绝。
两阶段都拒绝额外私钥参数，不保留旧签名入口。

工具不生成生产密钥。私钥只放各自受管 CI 签名环境，不提交源码、不进入客户端、
审核目录或产品包。当前私钥入口是可读取的 Ed25519 文件，HSM 接入尚未实现。
公开信任 JSON 与宿主 `parsePackageTrust` 一致：`version: 1`、`registryKey` 和
按发布者 ID 索引的 `publisherKeys`，所有公钥均为 Ed25519 SPKI PEM。
发行两把私钥的保管、审核责任、备份、轮换及宿主公开信任分发仍需正式落实；
分阶段工具并不代表已经配置完成这些生产流程。

## 正式交付所需配置

1. 确认发布者身份、公钥及密钥轮换责任，独立管理 Registry 权威密钥。
2. 将经批准的公开信任材料配置给宿主；当前入口是 `RUYIN_PACKAGE_TRUST_FILE`。
   用户手动下载并随意信任包内密钥不属于正式方案。
3. 通过下述目录准备工具保留已签包原始字节，生成签名后摘要与大小，再发布到受信下载地址。
   当前 `ruyin registry` 会重新构建未签名包，不能直接用它替代已签包的交付目录。
4. 使用真实获准发行包，在普通生产配置下验收预检、首次安装、版本更新、显式回退、卸载，
   并拒绝篡改、错误签名和不信任来源。临时密钥测试或历史夹具不能代替正式验收。

不要以允许未签名包的开发开关代替上述步骤。公钥入口或签名策略的运行时改动
需要下一个宿主候选，不追溯改变已经提交商店的 0.2.1 文件。

## 已签包目录准备

构建签名后执行，`--package` 可重复指定：

```powershell
node scripts/release/prepare-agent-registry.mjs `
  --package <signed.ruyinpkg> --out <new-directory> `
  --base-url https://<approved-download-host>/products `
  --trust <public-trust.json> --runtime-version 0.2.1-beta.1
```

每个输入都经实际宿主的强制签名预检，全部通过后生成目录：
`<product>/<product>-<version>.ruyinpkg`、`index.json`、`SHA256SUMS`。
包文件逐字节保留，索引中的 `signed` 由验证结果决定，不能靠人工改标签。
私钥、公钥配置和本机文件路径不进入分发目录；原输入与现有输出目录不被覆盖。
基础地址要求 HTTPS、无账号密码和查询参数；数字回环 HTTP 仅用于本机集成验证。

工具只在本地准备新目录，不上传、不更新现网指针。
上传时先发布不可变版本包，确认下载摘要，再最后更新目录指针。
索引本身仍依赖 HTTPS；客户端在实际安装时会再次验证包签名，不能把目录可读取当作包可信。

集成测试通过宿主现有目录客户端发起真实回环 HTTP 请求，核对下载字节、摘要，
并在生产签名要求下安装；未签名、不可信、篡改、重复版本及覆盖请求均拒绝。
CI 的 build 阶段强制执行该测试，未产生构建产物时不能将它静默跳过。

## 历史标书候选记录

2026-11-22 由产品当前源码重建 `bidproposal-1.17.1.ruyinpkg`，
SHA256 `b850d6c7e001b95ebc3d27510aaafc2832630048db733f3dd2aaafd799f2da10`。
它包含当前桌面 UI 与契约，仍未正式签名。产品源码保留在独立产品仓库；
RUYIN 仓库中的同名产品只是测试资料，不作为用户默认安装来源。
本记录不代表当前 Jadera 正式发行包，不应据此签发或关闭平台 #274。
