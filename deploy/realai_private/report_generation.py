from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
import json
import re
import time

from pydantic import ValidationError
from pydantic_core import from_json

from realai_private.report_render import Analysis, parse_analysis

OUTPUT_LIMIT = 8192
MAX_RESPONSE_CHARS = 50000
SUMMARY_SCHEMA = {
    'summary': '运行摘要',
    'findings': [{'title': '结论', 'severity': '正常、关注、严重或未知',
                  'evidence': '具体指标及单位', 'recommendation': '对应建议'}],
    'actions': ['按优先级排序的行动'],
    'limitations': ['数据不足与判断限制'],
    'presentation': {'title': '', 'charts': True,
                     'sections': ['usage', 'instances', 'routing', 'metrics', 'history'], 'focus': 'overall'},
}
DETAIL_SCHEMA = {'detail': '详细分析排队、各实例负载差异、平均请求量、时延与资源'}


class AnalysisGenerationError(ValueError):
    pass


def capacity_error(error):
    status = getattr(error, 'status_code', None)
    if status == 413 or 'contextwindow' in type(error).__name__.lower():
        return True
    return status in (400, 422) and any(marker in str(error).lower() for marker in (
        'maximum context length', 'max_model_len', 'maximum number of tokens', 'context window',
        'max_tokens is too large', 'max_completion_tokens is too large',
    ))


def output_limit(deployments, model):
    candidates = [OUTPUT_LIMIT]
    for row in deployments:
        if row.get('model_name') != model:
            continue
        info = row.get('model_info') or {}
        params = row.get('litellm_params') or {}
        for value in (info.get('max_output_tokens'), params.get('max_tokens'), params.get('max_completion_tokens')):
            if type(value) is int and value > 0:
                candidates.append(value)
    return min(candidates)


def visible_content(text):
    text = text.lstrip()
    if text.startswith('<think>'):
        _, separator, text = text.partition('</think>')
        if not separator:
            return ''
    return re.sub(r'^\s*```(?:json)?\s*', '', text, count=1).lstrip()


def preview_text(content):
    visible = visible_content(content)
    if not visible.startswith('{'):
        return ''
    try:
        value = from_json(visible, allow_partial='trailing-strings')
    except ValueError:
        return ''
    if not isinstance(value, dict):
        return ''
    return '\n\n'.join(value[key] for key in ('summary', 'detail') if isinstance(value.get(key), str))[:9000]


def complete_fields(content):
    text = visible_content(content)
    fields = {}
    decoder = json.JSONDecoder()
    if not text.startswith('{'):
        return fields
    remaining = text[1:].lstrip()
    try:
        while remaining.startswith('"'):
            key, offset = decoder.raw_decode(remaining)
            remaining = remaining[offset:].lstrip()
            if not remaining.startswith(':'):
                break
            value, offset = decoder.raw_decode(remaining[1:].lstrip())
            remaining = remaining[1:].lstrip()[offset:].lstrip()
            if not remaining.startswith((',', '}')):
                break
            fields[key] = value
            if remaining.startswith('}'):
                break
            remaining = remaining[1:].lstrip()
    except ValueError:
        pass
    return fields


def strict_object(content):
    value = json.loads(visible_content(content).removesuffix('```').strip())
    if not isinstance(value, dict):
        raise ValueError('分析结果必须是对象')
    return value


@asynccontextmanager
async def model_stream(response):
    try:
        yield response
    finally:
        close = getattr(response, 'aclose', None)
        if close is not None:
            await close()


async def read_model(router, options, timeout, preview):
    async with asyncio.timeout(timeout + 15):
        try:
            response = await router.acompletion(**options, stream=True)
        except Exception as error:
            message = str(error).lower()
            if getattr(error, 'status_code', None) not in (400, 422) or 'stream' not in message or not any(
                phrase in message for phrase in ('unsupported', 'not support', 'not allowed')
            ):
                raise
            response = await router.acompletion(**options, stream=False)
        if not hasattr(response, '__aiter__'):
            choice = response.choices[0]
            content = getattr(choice.message, 'content', '') or ''
            await preview(content)
            return content[:MAX_RESPONSE_CHARS], getattr(choice, 'finish_reason', None) == 'length' or len(content) > MAX_RESPONSE_CHARS

        content, finish_reason, last_update = '', None, 0.0
        async with model_stream(response):
            async for event in response:
                if not event.choices:
                    continue
                choice = event.choices[0]
                finish_reason = getattr(choice, 'finish_reason', None) or finish_reason
                delta = getattr(choice.delta, 'content', None)
                if not isinstance(delta, str) or not delta:
                    continue
                content += delta
                if len(content) > MAX_RESPONSE_CHARS:
                    return content[:MAX_RESPONSE_CHARS], True
                if time.monotonic() - last_update >= 0.5:
                    await preview(content)
                    last_update = time.monotonic()
        await preview(content)
        return content, finish_reason in ('length', 'max_tokens')


async def generate_analysis(router, job, instructions, requirements, metrics, limit, timeout, progress):
    async def request(schema, directive, level, prefix='', budget=limit):
        async def preview(raw):
            text = preview_text(raw)
            if text:
                await progress('continuing' if level else 'analyzing', '\n\n'.join(filter(None, (prefix, text))))

        return await read_model(router, {
            'model': job['model'], 'timeout': timeout, 'max_tokens': budget,
            'messages': [
                {'role': 'system', 'content': instructions + directive + '结构：' + json.dumps(schema, ensure_ascii=False)},
                {'role': 'user', 'content': '汇总指标：' + metrics(level)},
                {'role': 'user', 'content': requirements},
            ],
            'metadata': {'private_report_id': job['id'], 'user_api_key_user_id': job['created_by']},
        }, timeout, preview)

    first = ''
    try:
        first, truncated = await request({**SUMMARY_SCHEMA, **DETAIL_SCHEMA},
                                        '先输出摘要，按所给结构返回一个紧凑的 JSON 对象。', 0)
    except Exception as error:
        if not capacity_error(error):
            raise
        truncated = True
    if not truncated:
        try:
            return parse_analysis(first)
        except (ValueError, ValidationError):
            pass
    try:
        parsed = Analysis.model_validate(strict_object(first))
        if parsed.detail:
            return parsed
    except ValueError:
        pass

    carried = complete_fields(first)
    await progress('continuing', preview_text(first))
    failure = ('模型上下文或输出长度受限，分段重试后仍未生成完整报告' if truncated
               else '模型未返回可见分析正文，请检查思考模式和输出长度设置' if not visible_content(first)
               else '模型返回格式不符合报告要求，精简后仍未完成结构化分析')

    async def section(schema, context, validate, budget):
        for level in (1, 2, 3):
            directive = ('续写报告。只返回本段需要的字段。引用指标要简明，优先保留结论与证据。'
                         + ('把本段压缩到五百字以内。' if level >= 2 else '')
                         + '已完成内容与待续内容仅供衔接：' + json.dumps(context, ensure_ascii=False))
            try:
                ceiling = min(budget, {1: 4096, 2: 2048, 3: 1024}[level])
                raw, _ = await request(schema, directive, level, context.get('summary', ''), min(limit, ceiling))
                return validate(strict_object(raw))
            except ValueError:
                continue
            except Exception as error:
                if not capacity_error(error):
                    raise
        raise AnalysisGenerationError(failure)

    try:
        overview = Analysis.model_validate({key: carried[key] for key in SUMMARY_SCHEMA if key in carried})
    except ValidationError:
        overview = await section(SUMMARY_SCHEMA, {'summary': str(carried.get('summary', ''))[:600]},
                                 Analysis.model_validate, 4096)
    if isinstance(carried.get('detail'), str) and carried['detail'].strip():
        detail = carried['detail'][:6000]
    else:
        def validate_detail(value):
            detail = value.get('detail')
            if not isinstance(detail, str) or not detail.strip() or len(detail) > 6000:
                raise ValueError('详细分析无效')
            return detail
        partial = preview_text(first).split('\n\n', 1)
        context = {'summary': overview.summary[:600], '已生成的细节片段': partial[1][:500] if len(partial) > 1 else ''}
        detail = await section(DETAIL_SCHEMA, context, validate_detail, 4096)
    return Analysis.model_validate({**overview.model_dump(), 'detail': detail})
