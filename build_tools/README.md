# build_tools


## 快速开始



# 直接：
cd $DS_ROOT/build_tools    # DS_ROOT 默认指向 DocumentServer/

# 一键全量编译(代码没有修改不需要执行)
python3 build_all.py

# 重打 Docker 镜像 + 热替换容器
sudo ./docker_build_reload.sh


## 迁移机器

把整个 `DocumentServer/` 目录拷到新机器（`build_tools/` 在源码仓库内，跟随移动）。新机器只需：

```bash
# 1. 系统工具（apt）
sudo apt install -y build-essential cmake ninja-build python3 \
    default-jdk-headless git curl

# 2. Node.js（如果 build_tools/tools/linux/node/ 也一并拷过来，跳过 A.2）
# 3. 编译 v8（如果 /home/hjg/v8/ 也拷过来，且 libv8_monolith.a 存在，跳过 A.3）

cd build_tools
python3 build_all.py        # 编译
./docker_build.sh           # 打镜像
sudo ./docker_build_reload.sh
```

完整步骤见 [MANUAL.md](./MANUAL.md)。

## AI 写作助手插件

`sdkjs-plugins/plugin-aiwriter/` 是一个自定义的 ONLYOFFICE 插件，停在编辑器右侧
面板里，用大模型润色/扩写/精简/续写/翻译/总结选中的文字，并把结果写回文档。

模型用的是国内的厂商：**MiniMax**、**智谱 GLM**、**DeepSeek**——三家都提供
Anthropic 兼容的 `/v1/messages` 接口，所以插件一套协议通吃。

模型请求默认不直接从浏览器发（密钥不能进浏览器，跨域也常被拒），而是走
DocumentServer 自带的 `/ai-proxy`：它用编辑器会话令牌鉴权，校验目标 URL 属于
已配置的服务商，然后注入服务商凭据并把响应原样流回来。

### 服务端配置

`custom-local.json` 里已经带了 `aiSettings`（含 MiniMax、智谱的 key）：

```json
"aiSettings": {
  "version": 3,
  "timeout": "5m",
  "providers": {
    "minimax":  {"url": "https://api.minimaxi.com/anthropic",    "key": "sk-cp-...", "allowUserKey": true},
    "zhipu":    {"url": "https://open.bigmodel.cn/api/anthropic", "key": "2756...",  "allowUserKey": true},
    "deepseek": {"url": "https://api.deepseek.com/anthropic",     "key": "",         "allowUserKey": true}
  },
  "models": [
    {"id": "MiniMax-M4",    "name": "MiniMax M4",    "provider": "minimax"},
    {"id": "glm-4.6",       "name": "GLM-4.6",       "provider": "zhipu"},
    {"id": "deepseek-chat", "name": "DeepSeek Chat", "provider": "deepseek"}
  ],
  "actions": {"Chat": {"model": "MiniMax-M4"}}
}
```

`allowUserKey: true` 表示允许用户在插件面板里填自己的 key 覆盖服务端那份——
用户填的 key 放在请求体的 `key` 字段里，仍然由 proxy 注入，不会出现在上游请求
头的日志里；服务端没配 key 的服务商（比如上面的 deepseek），就等用户填。

想换 key 或加服务商，部署时把带 `aiSettings` 的文件挂进去，entrypoint 启动时
会合并进 `/etc/onlyoffice/documentserver/local.json`：

```bash
cat > ai-local.json <<'EOF'
{
  "aiSettings": {
    "providers": {
      "minimax": {"url": "https://api.minimaxi.com/anthropic", "key": "sk-cp-..."}
    }
  }
}
EOF

docker run -d --name onlyoffice-documentserver -p 80:80 \
  -v "$PWD/ai-local.json:/etc/onlyoffice/documentserver/ai-local.json:ro" \
  onlyoffice/documentserver:local
```

注意 `aiSettings.actions` 里至少要有一个 action 指定 model，否则服务端不会下发
AI 配置，插件会一直提示"服务端没有下发 AI 配置"。

插件本身的说明（动作列表、面板里的 API 设置、模型参数规则、部署方式）见
[`sdkjs-plugins/plugin-aiwriter/README.md`](../sdkjs-plugins/plugin-aiwriter/README.md)。
