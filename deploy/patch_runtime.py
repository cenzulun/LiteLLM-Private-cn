from pathlib import Path
import shutil
import sysconfig


root = Path(sysconfig.get_path("purelib")) / "litellm/proxy"
stream_path = root.parent / "litellm_core_utils/streaming_handler.py"
stream_source = stream_path.read_text(encoding="utf-8")
stream_anchor = """                    if self.sent_last_chunk is True:
                        processed_chunk = await self._call_post_streaming_deployment_hook(processed_chunk)
"""
stream_replacement = """                    processed_chunk = await self._call_post_streaming_deployment_hook(processed_chunk)
                    if self.sent_last_chunk is True:
"""
stream_source = stream_source.replace(stream_replacement, stream_anchor, 1)
observe_anchor = """                    if processed_chunk is None:
                        continue

"""
observe_hook = """                    from realai_private.routing_telemetry import observe_stream_chunk
                    await observe_stream_chunk(self.logging_obj.model_call_details, processed_chunk)

"""
if observe_hook not in stream_source:
    if stream_source.count(observe_anchor) != 1:
        raise RuntimeError("未找到唯一流式观测安装点，停止构建")
    stream_source = stream_source.replace(observe_anchor, observe_anchor + observe_hook, 1)
stream_path.write_text(stream_source, encoding="utf-8")
provider_path = root.parent / "litellm_core_utils/get_llm_provider_logic.py"
provider_source = provider_path.read_text(encoding="utf-8")
provider_hook = """        # Private compatible-provider migration: explicit api_base is required.
        from realai_private.providers import normalize_compatible_provider
        model, custom_llm_provider = normalize_compatible_provider(
            model, custom_llm_provider, api_base
        )

"""
if provider_hook not in provider_source:
    anchor = "        dynamic_api_key = None\n"
    if provider_source.count(anchor) != 1:
        raise RuntimeError("未找到唯一协议解析安装点，停止构建")
    provider_path.write_text(provider_source.replace(anchor, provider_hook + anchor, 1), encoding="utf-8")
path = root / "proxy_server.py"
source = path.read_text(encoding="utf-8")
cleanup_anchor = """        router_model_ids: Final = registry.names(kind="ids")
"""
cleanup_hook = """        # Private routing clones are reconciled from the persisted routing document.
        # DB model refresh must not evict them while requests/fallbacks are running.
        from realai_private.deployment_visibility import managed_line_ids
        combined_id_list.extend(managed_line_ids(registry.deployments()))
"""
if cleanup_hook not in source:
    if source.count(cleanup_anchor) != 1:
        raise RuntimeError("未找到唯一路由副本同步安装点，停止构建")
    source = source.replace(cleanup_anchor, cleanup_anchor + cleanup_hook, 1)

sync_anchor = """        await self._add_router_settings_from_db_config(llm_router=llm_router, prisma_client=prisma_client)

        return still_desired_ids
"""
sync_replacement = """        await self._add_router_settings_from_db_config(llm_router=llm_router, prisma_client=prisma_client)

        # Rebuild clones after source credentials, replicas and DB router settings change.
        from realai_private.route_config import synchronizer
        synchronizer.apply()
        if llm_router is not None:
            llm_model_list = llm_router.registry().deployments()

        return still_desired_ids
"""
if sync_replacement not in source:
    if source.count(sync_anchor) != 1:
        raise RuntimeError("未找到唯一路由配置恢复安装点，停止构建")
    source = source.replace(sync_anchor, sync_replacement, 1)
model_catalog_patches = (
    (
        '    from litellm.proxy.utils import create_model_info_response\n\n'
        '    model_info: Final = create_model_info_response(\n',
        '    from litellm.proxy.utils import create_model_info_response\n'
        '    from realai_private.deployment_visibility import published_line_model\n\n'
        '    if published_line_model(lookup_id, llm_router):\n'
        '        return create_model_info_response(model_id=response_id, provider="realai")\n\n'
        '    model_info: Final = create_model_info_response(\n',
    ),
    (
        '    # Get provider information from the router deployment\n',
        '    from realai_private.deployment_visibility import published_line_model\n\n'
        '    if published_line_model(resolved_model_id, llm_router):\n'
        '        return create_model_info_response(model_id=model_id, provider="realai")\n\n'
        '    # Get provider information from the router deployment\n',
    ),
    (
        '            model_info = create_model_info_response(\n'
        '                model_id=lookup_id,\n'
        '                provider="openai",\n'
        '                include_metadata=include_metadata or False,\n'
        '                fallback_type=fallback_type,\n'
        '                llm_router=llm_router,\n'
        '            )\n'
        '            model_info["id"] = response_id\n'
        '            model_data.append(model_info)\n',
        '            model_data.append(_listed_model_info(response_id, lookup_id, include_metadata or False, fallback_type))\n',
    ),
    (
        "async def _listing_hidden_names(healthy_only: bool | None) -> frozenset[str]:\n",
        "async def _listing_hidden_names(healthy_only: bool | None) -> frozenset[str]:\n"
        "    from realai_private.deployment_visibility import hidden_runtime_model_names\n",
    ),
    (
        "    return frozenset(blocked_names | unhealthy_names)\n",
        "    return frozenset(blocked_names | unhealthy_names | hidden_runtime_model_names(llm_router))\n",
    ),
    (
        "    hidden_names: Final = blocked_names | unhealthy_names\n",
        "    from realai_private.deployment_visibility import hidden_runtime_model_names\n"
        "    hidden_names: Final = blocked_names | unhealthy_names | hidden_runtime_model_names(llm_router)\n",
    ),
    (
        '    listed_group_names: Final = tuple(name for name in all_models_str if name not in undiscoverable_group_names)\n',
        '    from realai_private.deployment_visibility import hidden_runtime_model_names\n'
        '    hidden_group_names: Final = undiscoverable_group_names | hidden_runtime_model_names(llm_router)\n'
        '    listed_group_names: Final = tuple(name for name in all_models_str if name not in hidden_group_names)\n',
    ),
    (
        '    allowed_team_ids: Final = await _get_caller_byok_team_scope(user_api_key_dict, prisma_client)\n\n'
        '    # If modelId is provided, search for the specific model\n',
        '    from realai_private.deployment_visibility import visible_deployments\n'
        '    allowed_team_ids: Final = await _get_caller_byok_team_scope(user_api_key_dict, prisma_client)\n\n'
        '    # If modelId is provided, search for the specific model\n',
    ),
    (
        '                for m in matched_models[0]\n',
        '                for m in visible_deployments(matched_models[0])\n',
    ),
    (
        '            for m in copy.deepcopy(llm_router.registry().all())\n',
        '            for m in copy.deepcopy(visible_deployments(llm_router.registry().all()))\n',
    ),
    (
        '    if litellm_model_id is not None:\n'
        '        # user is trying to get specific model from litellm router\n',
        '    from realai_private.deployment_visibility import visible_deployments\n\n'
        '    if litellm_model_id is not None:\n'
        '        # user is trying to get specific model from litellm router\n',
    ),
    (
        '        if deployment_info is None or await _deployment_hidden_by_listing_callbacks(deployment_info, user_api_key_dict):\n',
        '        if (deployment_info is None or not visible_deployments([deployment_info.model_dump()])\n'
        '                or await _deployment_hidden_by_listing_callbacks(deployment_info, user_api_key_dict)):\n',
    ),
    (
        '    all_models.extend(alias_models)\n\n    allowed_model_names: Final = await _get_v1_model_info_allowed_model_names_with_access_groups(\n',
        '    all_models = [dict(deployment) for deployment in visible_deployments([*all_models, *alias_models])]\n\n'
        '    allowed_model_names: Final = await _get_v1_model_info_allowed_model_names_with_access_groups(\n',
    ),
)
for original, updated in model_catalog_patches:
    if updated not in source:
        if source.count(original) != 1:
            raise RuntimeError(f"未找到唯一模型列表安装点，停止构建：{original.splitlines()[0]}")
        source = source.replace(original, updated, 1)
addition = "\nfrom realai_private.middleware import install as install_private_deployment\ninstall_private_deployment(app)\n"
if addition not in source:
    source += addition
path.write_text(source, encoding="utf-8")
types_path = root / "_types.py"
types_source = types_path.read_text(encoding="utf8")
model_list_anchor = '        # models\n        *MODEL_LIST_ROUTES,\n'
model_list_detail = '        "/v1/models/{model_id}",\n        "/models/{model_id}",\n'
if model_list_anchor + model_list_detail not in types_source:
    if types_source.count(model_list_anchor) != 1:
        raise RuntimeError("未找到唯一模型详情权限安装点，停止构建")
    types_path.write_text(types_source.replace(model_list_anchor, model_list_anchor + model_list_detail, 1), encoding="utf8")
access_path = root / 'auth/fallback_model_access.py'
access_source = access_path.read_text(encoding='utf8')
access_anchor = '        return await is_model_authorized_for_token(model=model, valid_token=valid_token, llm_router=ctx)\n'
access_hook = '''        from realai_private.deployment_visibility import fallback_authorization_model
        model = fallback_authorization_model(model, ctx)
'''
if access_hook not in access_source:
    if access_source.count(access_anchor) != 1:
        raise RuntimeError('未找到唯一线路备用权限安装点，停止构建')
    access_path.write_text(access_source.replace(access_anchor, access_hook + access_anchor, 1), encoding='utf8')
core_path = root.parent / 'router_rust/core.py'
core_source = core_path.read_text(encoding='utf8')
delay_import = '\nfrom realai_private.deployment_visibility import retry_sleep_seconds\n'
if delay_import not in core_source:
    anchor = 'import asyncio\nimport contextlib\n'
    if core_source.count(anchor) != 1 or core_source.count('_sleep_seconds(step)') != 3:
        raise RuntimeError('未找到唯一节点重试间隔安装点，停止构建')
    core_source = core_source.replace(anchor, anchor + delay_import, 1)
    core_source = core_source.replace('_sleep_seconds(step)', 'retry_sleep_seconds(_sleep_seconds(step), driver)')
entry_anchor = '        self._refuse_deleted_reads({**request, **(overrides or {})})\n'
entry_hook = '''        from realai_private.deployment_visibility import canvas_execution_request
        request = canvas_execution_request(request, self)
'''
if entry_hook not in core_source:
    if core_source.count(entry_anchor) != 1:
        raise RuntimeError('未找到唯一画布入口执行安装点，停止构建')
    core_source = core_source.replace(entry_anchor, entry_hook + entry_anchor, 1)
core_path.write_text(core_source, encoding='utf8')
drive_anchor = '''        routed: Final = (
            overrides if passthrough is None else {**(overrides or {}), "passthrough_on_no_deployment": True}
        )
'''
drive_hook = '''        from realai_private.deployment_visibility import node_execution_request
        request = await node_execution_request(request, self)
'''
if drive_hook not in core_source:
    if core_source.count(drive_anchor) != 1:
        raise RuntimeError('未找到唯一节点策略执行安装点，停止构建')
    core_source = core_source.replace(drive_anchor, drive_hook + drive_anchor, 1)
balance_anchor = '''        strategy, selector, model, candidates = inputs
        pinned: Final = bool(request.get("_encrypted_content_affinity_pinned")) and len(candidates) == 1
'''
balance_hook = '''        from realai_private.line_balance import balance_candidates, finish_balance
        shortlist, session_key, decision = await balance_candidates(model, candidates, request, self._cache)
'''
if balance_hook not in core_source:
    pick_anchor = '''                model,
                candidates,
                messages,
                input,
                dict(request),
                # `_async_get_available_deployment` reserves'''
    finish_anchor = '''        if picked is not None and selector is not None and self._selectors.is_override(strategy, selector):
'''
    if any(core_source.count(anchor) != 1 for anchor in (balance_anchor, pick_anchor, finish_anchor)):
        raise RuntimeError('未找到线路均衡策略安装点，停止构建')
    core_source = core_source.replace(balance_anchor, balance_anchor + balance_hook, 1)
    core_source = core_source.replace(pick_anchor, pick_anchor.replace("                candidates,", "                shortlist,"), 1)
    core_source = core_source.replace(finish_anchor, '''        picked = await finish_balance(picked, candidates, session_key, decision, self._cache)
''' + finish_anchor, 1)
core_path.write_text(core_source, encoding='utf8')
filters_path = core_path.parent / 'steps/callbacks.py'
filters_source = filters_path.read_text(encoding='utf8')
filters_hook = '''    async def _realai_session_preference(self, step, request, candidates):
        from realai_private.line_balance import prefer_session_deployment
        narrowed = _request_with_failed_ids(request, step)
        return await prefer_session_deployment(
            str(step.get("model_group")), self._records_of(candidates), narrowed, self._cache
        )

'''
if filters_hook not in filters_source:
    filters_anchor = '    async def _answer_callback_filters(\n'
    early_return = '            return (list(dict.fromkeys(candidates)), None), None\n'
    final_return = '        return (kept, preferred_id), None\n'
    if any(filters_source.count(anchor) != 1 for anchor in (filters_anchor, early_return, final_return)):
        raise RuntimeError('未找到随机均衡会话亲和安装点，停止构建')
    filters_source = filters_source.replace(filters_anchor, filters_hook + filters_anchor, 1)
    filters_source = filters_source.replace(early_return, '''            kept = list(dict.fromkeys(candidates))
            return (kept, await self._realai_session_preference(step, request, kept)), None
''', 1)
    filters_source = filters_source.replace(final_return, '''        if preferred_id is None:
            preferred_id = await self._realai_session_preference(step, request, kept)
''' + final_return, 1)
    filters_path.write_text(filters_source, encoding='utf8')
ui = Path("/app/ui-out")
target = root / "_experimental/out"
if ui.exists() and (ui / "index.html").exists():
    if target.exists(): shutil.rmtree(target)
    shutil.copytree(ui, target)
