"""内置平台模板：常见供应商的 base_url 与调用协议。

调研时间 2026-10-30，来源见各条 docs。这些平台都提供 OpenAI 兼容端点，
因此大部分只需要填 Key 即可直接使用。
"""

PLATFORMS = [
    {
        "id": "volcengine",
        "name": "火山方舟（字节）",
        "base_url": "https://ark.cn-beijing.volces.com/api/v3",
        "adapter": "volcengine",
        "docs": "https://console.volcengine.com/ark/region:cn-beijing/docs/compatible-with-openai-sdk",
        "notes": "文本/图片/视频（Seedance）均在此端点；模型 ID 需先在方舟控制台开通",
    },
    {
        "id": "liblibai",
        "name": "LiblibAI / LibTV（媒体编辑中转）",
        "base_url": "https://api.liblib.tv",
        "adapter": "liblibai",
        "docs": "https://www.liblib.art",
        "notes": "媒体编辑能力（去背景/抠图/擦除/扩图/补光/高清放大/视频增强/去字幕/抠图/人声分离）；任务走 base_url，网关推理走「网关推理域名」（bridge_url）",
    },
    {
        "id": "dashscope",
        "name": "阿里云百炼（通义）",
        "base_url": "https://dashscope.aliyuncs.com/compatible-mode/v1",
        "adapter": "dashscope",
        "docs": "https://help.aliyun.com/zh/model-studio/compatibility-of-openai-with-dashscope",
        "notes": "通义千问、通义万相（图片）走兼容模式；海外地域 base_url 不同",
    },
    {
        "id": "qianfan",
        "name": "百度千帆（文心）",
        "base_url": "https://qianfan.baidubce.com/v2",
        "adapter": "chat_completions",
        "docs": "https://cloud.baidu.com/doc/qianfan/s/Hmh4suq26",
        "notes": "千帆 v2 兼容 OpenAI SDK",
    },
    {
        "id": "hunyuan",
        "name": "腾讯混元",
        "base_url": "https://api.hunyuan.cloud.tencent.com/v1",
        "adapter": "chat_completions",
        "docs": "https://cloud.tencent.com/document/product/1729",
        "notes": "官方已公告逐步迁移至 TokenHub，现有服务仍可用",
    },
    {
        "id": "mimo",
        "name": "小米 MiMo",
        "base_url": "https://token-plan-cn.xiaomimimo.com/v1",
        "adapter": "chat_completions",
        "docs": "https://mimo.mi.com/docs/zh-CN/api/audio/tts",
        "notes": "TTS 走 chat/completions（文本放 assistant 消息），不支持 /audio/speech",
    },
    {
        "id": "bailian-intl",
        "name": "阿里云百炼（海外）",
        "base_url": "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
        "adapter": "chat_completions",
        "docs": "https://www.alibabacloud.com/help/zh/model-studio/compatibility-of-openai-with-dashscope",
        "notes": "新加坡等海外地域",
    },
    {
        "id": "zhipu",
        "name": "智谱 AI（GLM）",
        "base_url": "https://open.bigmodel.cn/api/paas/v4",
        "adapter": "chat_completions",
        "docs": "https://docs.bigmodel.cn/cn/guide/develop/http/introduction",
        "notes": "路径是 /api/paas/v4；GLM-4 系列、CogView（图片）、CogVideoX（视频）",
    },
    {
        "id": "moonshot",
        "name": "月之暗面 Kimi",
        "base_url": "https://api.moonshot.cn/v1",
        "adapter": "chat_completions",
        "docs": "https://platform.kimi.com/docs/api/overview",
        "notes": "兼容 OpenAI SDK（/models 端点可能不开放，可手填模型 ID）",
    },
    {
        "id": "stepfun",
        "name": "阶跃星辰 StepFun",
        "base_url": "https://api.stepfun.com/v1",
        "adapter": "chat_completions",
        "docs": "https://platform.stepfun.ai/docs/en/guides/developer/openai",
        "notes": "国内用 api.stepfun.com，海外用 api.stepfun.ai；Step 系列含图片/视频",
    },
    {
        "id": "minimax",
        "name": "MiniMax",
        "base_url": "https://api.minimax.chat/v1",
        "adapter": "minimax",
        "docs": "https://platform.minimax.io/docs/api-reference/text-chat-openai",
        "notes": "文本走 OpenAI 兼容；语音（T2A）与视频（Hailuo）是自有接口，需单独适配",
    },
    {
        "id": "deepseek",
        "name": "深度求索 DeepSeek",
        "base_url": "https://api.deepseek.com/v1",
        "adapter": "chat_completions",
        "docs": "https://platform.deepseek.com/api-docs",
        "notes": "兼容 OpenAI SDK；deepseek-chat / deepseek-reasoner",
    },
    {
        "id": "baichuan",
        "name": "百川智能",
        "base_url": "https://api.baichuan-ai.com/v1",
        "adapter": "chat_completions",
        "docs": "https://platform.baichuan-ai.com/docs/api",
        "notes": "兼容 OpenAI SDK（/models 端点可能不开放，可手填模型 ID）",
    },
    {
        "id": "lingyi",
        "name": "零一万物 Yi",
        "base_url": "https://api.lingyiwanwu.com/v1",
        "adapter": "chat_completions",
        "docs": "https://platform.lingyiwanwu.com/docs",
        "notes": "兼容 OpenAI SDK（/models 端点可能不开放，可手填模型 ID）",
    },
    {
        "id": "sensenova",
        "name": "商汤日日新",
        "base_url": "https://token.sensenova.cn/v1",
        "adapter": "chat_completions",
        "docs": "https://www.sensecore.cn/help/docs/model-as-a-service/nova/overview/compatible-mode",
        "notes": "实测可用：token.sensenova.cn/v1；sensenova-6.8-flash-lite 支持图片理解",
    },
    {
        "id": "spark",
        "name": "讯飞星火",
        "base_url": "https://spark-api-open.xf-yun.com/v1",
        "adapter": "chat_completions",
        "docs": "https://www.xfyun.cn/doc/spark/HTTP%E8%B0%83%E7%94%A8%E6%96%87%E6%A1%A3.html",
        "notes": "兼容 OpenAI SDK；模型名带版本后缀如 generalv3.5",
    },
    {
        "id": "internai",
        "name": "上海 InternAI",
        "base_url": "https://discovery-api.intern-ai.org.cn/v1",
        "adapter": "chat_completions",
        "docs": "https://intern-ai.org.cn",
        "notes": "实测可用；含 deepseek / glm / kimi / minimax / qwen / intern 等 13 个模型",
    },
    {
        "id": "anthropic",
        "name": "Anthropic 官方（Claude）",
        "base_url": "https://api.anthropic.com/v1",
        "adapter": "anthropic_messages",
        "docs": "https://docs.anthropic.com/en/api/messages",
        "notes": "使用 x-api-key 鉴权；图片走 content block",
    },
    {
        "id": "openai",
        "name": "OpenAI 官方",
        "base_url": "https://api.openai.com/v1",
        "adapter": "chat_completions",
        "docs": "https://platform.openai.com/docs/api-reference",
        "notes": "默认走 Chat Completions，可覆盖文本/图片(/images/generations)/语音(/audio/speech)；"
        "如需新版 Responses API，把协议改成 Responses 即可（仅文本）",
    },
]


def find_platform(platform_id: str) -> dict | None:
    for p in PLATFORMS:
        if p["id"] == platform_id:
            return p
    return None
