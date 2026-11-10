"""MCP tool catalog and metadata cache handling for the CGS agent."""

from __future__ import annotations

import json
from typing import Any

from fastapi import HTTPException

from agent.metadata_cache import default_metadata_cache
from agent.prompt_templates import prompt_system_message
from agent.result_codec import DEFAULT_RESULT_CODEC
from agent.transport.mcp_tools import McpToolDescriptions

REQUIRED_MCP_TOOLS = frozenset({'cgs_reset_work_state'})
DEFAULT_HIDDEN_TOOL_NAMES = frozenset({'cgs_reset_work_state', 'cgs_list_sites'})
BACKEND_OWNED_OPENAI_TOOLS: tuple[dict[str, Any], ...] = (
    {
        'type': 'function',
        'function': {
            'name': 'cgs_supervisor_triage',
            'description': 'Run one redViewer CGS supervisor triage cycle, including deterministic queue maintenance, backlog discovery, prioritized recommendations, and the next safe inspection/planner tool for attention tasks.',
            'parameters': {
                'type': 'object',
                'properties': {
                    'limit': {
                        'type': 'integer',
                        'minimum': 1,
                        'maximum': 20,
                        'description': 'Maximum recommendation rows to return. Defaults to 5.',
                    },
                },
                'additionalProperties': False,
            },
        },
    },
    {
        'type': 'function',
        'function': {
            'name': 'cgs_queue_status',
            'description': 'List redViewer-owned CGS background queue status, active tasks, failed tasks, needs_user tasks, CGS submit backpressure, and supervisor state so the agent can discover work without a task_id.',
            'parameters': {
                'type': 'object',
                'properties': {
                    'statuses': {
                        'type': 'array',
                        'items': {
                            'type': 'string',
                            'enum': ['queued_waiting_cgs', 'running', 'completed', 'failed', 'cancelled', 'needs_user'],
                        },
                        'description': 'Optional status filter. Defaults to queued_waiting_cgs, running, failed, and needs_user.',
                    },
                    'limit': {
                        'type': 'integer',
                        'minimum': 1,
                        'maximum': 50,
                        'description': 'Maximum task rows to return. Defaults to 10.',
                    },
                },
                'additionalProperties': False,
            },
        },
    },
    {
        'type': 'function',
        'function': {
            'name': 'cgs_inspect_task',
            'description': 'Inspect a redViewer-owned CGS background task by task_id, including snapshot, recent events, and supervisor state.',
            'parameters': {
                'type': 'object',
                'properties': {
                    'task_id': {
                        'type': 'string',
                        'description': 'The task_id returned by cgs_submit_books.',
                    },
                    'after_event_seq': {
                        'type': 'integer',
                        'minimum': 0,
                        'description': 'Only return task events with seq greater than this value.',
                    },
                },
                'required': ['task_id'],
                'additionalProperties': False,
            },
        },
    },
    {
        'type': 'function',
        'function': {
            'name': 'cgs_watch_task',
            'description': 'Watch incremental events for a redViewer-owned CGS background task by task_id and event cursor without returning the full task payload.',
            'parameters': {
                'type': 'object',
                'properties': {
                    'task_id': {
                        'type': 'string',
                        'description': 'The task_id returned by cgs_submit_books.',
                    },
                    'after_event_seq': {
                        'type': 'integer',
                        'minimum': 0,
                        'description': 'Only return task events with seq greater than this value. Use 0 for the first watch call.',
                    },
                },
                'required': ['task_id'],
                'additionalProperties': False,
            },
        },
    },
    {
        'type': 'function',
        'function': {
            'name': 'cgs_redrive_task',
            'description': 'Redrive a redViewer-owned needs_user CGS task into a child background download task after resolving the submit mapping.',
            'parameters': {
                'type': 'object',
                'properties': {
                    'parent_task_id': {
                        'type': 'string',
                        'description': 'The needs_user parent task_id to redrive.',
                    },
                    'session_id': {
                        'type': 'string',
                        'description': 'CGS session_id to submit the mapped payload.',
                    },
                    'book_keys': {
                        'type': 'array',
                        'items': {'type': 'string'},
                        'description': 'CGS book keys for whole-book submission. Use [] when episode_selections is provided.',
                    },
                    'episode_selections': {
                        'type': 'array',
                        'items': {
                            'type': 'object',
                            'properties': {
                                'book_key': {'type': 'string'},
                                'episode_keys': {
                                    'type': 'array',
                                    'items': {'type': 'string'},
                                },
                            },
                            'required': ['book_key', 'episode_keys'],
                            'additionalProperties': False,
                        },
                        'description': 'Exact mapped episode keys to submit.',
                    },
                    'episode_select': {
                        'type': 'object',
                        'properties': {
                            'mode': {'type': 'string', 'enum': ['latest', 'first', 'all']},
                            'num': {'type': 'integer', 'minimum': 1},
                        },
                        'required': ['mode', 'num'],
                        'additionalProperties': False,
                    },
                    'reason': {
                        'type': 'string',
                        'description': 'Short reason for the redrive, for example episode_mapping_resolved.',
                    },
                },
                'required': ['parent_task_id', 'session_id'],
                'additionalProperties': False,
            },
        },
    },
    {
        'type': 'function',
        'function': {
            'name': 'cgs_redrive_plan',
            'description': 'Redrive multiple planned payloads from a redViewer-owned needs_user CGS task into child background download tasks after a planner returns redrive_payloads.',
            'parameters': {
                'type': 'object',
                'properties': {
                    'parent_task_id': {
                        'type': 'string',
                        'description': 'The needs_user parent task_id to redrive.',
                    },
                    'redrive_payloads': {
                        'type': 'array',
                        'minItems': 1,
                        'maxItems': 20,
                        'items': {
                            'type': 'object',
                            'properties': {
                                'session_id': {'type': 'string'},
                                'book_keys': {
                                    'type': 'array',
                                    'items': {'type': 'string'},
                                },
                                'episode_selections': {
                                    'type': 'array',
                                    'items': {
                                        'type': 'object',
                                        'properties': {
                                            'book_key': {'type': 'string'},
                                            'episode_keys': {
                                                'type': 'array',
                                                'items': {'type': 'string'},
                                            },
                                        },
                                        'required': ['book_key', 'episode_keys'],
                                        'additionalProperties': False,
                                    },
                                },
                                'episode_select': {
                                    'type': 'object',
                                    'properties': {
                                        'mode': {'type': 'string', 'enum': ['latest', 'first', 'all']},
                                        'num': {'type': 'integer', 'minimum': 1},
                                    },
                                    'required': ['mode', 'num'],
                                    'additionalProperties': False,
                                },
                            },
                            'required': ['session_id'],
                            'additionalProperties': False,
                        },
                        'description': 'Planner-produced redrive_payloads. Each item must include session_id and either book_keys or exact episode_selections.',
                    },
                    'reason': {
                        'type': 'string',
                        'description': 'Short reason for the redrive plan, for example repair_retry_split_planned.',
                    },
                },
                'required': ['parent_task_id', 'redrive_payloads'],
                'additionalProperties': False,
            },
        },
    },
    {
        'type': 'function',
        'function': {
            'name': 'cgs_redrive_repair_plan',
            'description': 'Approve and redrive the stored verified repair_plan on a redViewer-owned needs_user CGS task. Use this instead of reconstructing repair_plan.redrive_payload by hand.',
            'parameters': {
                'type': 'object',
                'properties': {
                    'parent_task_id': {
                        'type': 'string',
                        'description': 'The needs_user parent task_id with dlq.repair_plan.',
                    },
                    'reason': {
                        'type': 'string',
                        'description': 'Short approval/redrive reason, for example approved_cross_site_repair_plan.',
                    },
                    'approved_by': {
                        'type': 'string',
                        'description': 'Approval actor label for the audit trail. Use rv_agent unless the user explicitly supplies another label.',
                    },
                    'approve_model_proposal': {
                        'type': 'boolean',
                        'description': 'Must be true to execute repair plans derived from validated_mapping_proposal or other non-deterministic mapping sources.',
                    },
                },
                'required': ['parent_task_id'],
                'additionalProperties': False,
            },
        },
    },
    {
        'type': 'function',
        'function': {
            'name': 'cgs_cancel_task',
            'description': 'Cancel a redViewer-owned CGS background task and record a structured user reason for future automation guardrails.',
            'parameters': {
                'type': 'object',
                'properties': {
                    'task_id': {
                        'type': 'string',
                        'description': 'The CGS background task_id to cancel.',
                    },
                    'reason': {
                        'type': 'string',
                        'enum': ['user_stop', 'not_interested', 'wrong_book', 'wrong_site', 'storage_limit', 'manual_pause'],
                        'description': 'Why the task is being cancelled. Use not_interested/manual_pause only when the user explicitly expresses that preference.',
                    },
                    'message': {
                        'type': 'string',
                        'description': 'Optional short user-facing note about the cancellation.',
                        'maxLength': 200,
                    },
                    'remember': {
                        'type': 'boolean',
                        'description': 'Whether this reason may be used as taste-memory evidence. Defaults to true.',
                    },
                },
                'required': ['task_id'],
                'additionalProperties': False,
            },
        },
    },
    {
        'type': 'function',
        'function': {
            'name': 'cgs_plan_reader_redrive',
            'description': 'Plan a deterministic redrive payload for a needs_user reader-completed CGS task after cgs_list_book_episodes returns exact episode data.',
            'parameters': {
                'type': 'object',
                'properties': {
                    'parent_task_id': {
                        'type': 'string',
                        'description': 'The needs_user reader-completed parent task_id to map.',
                    },
                    'session_id': {
                        'type': 'string',
                        'description': 'CGS session_id to include in the planned redrive payload.',
                    },
                    'book_key': {
                        'type': 'string',
                        'description': 'CGS book_key from cgs_list_book_episodes.',
                    },
                    'episodes': {
                        'type': 'array',
                        'items': {
                            'type': 'object',
                            'properties': {
                                'episode_key': {'type': 'string'},
                                'idx': {},
                                'name': {'type': 'string'},
                                'downloaded': {'type': 'boolean'},
                            },
                            'required': ['episode_key', 'idx', 'name'],
                            'additionalProperties': True,
                        },
                        'description': 'Episodes returned by cgs_list_book_episodes for the same book_key.',
                    },
                    'max_next': {
                        'type': 'integer',
                        'minimum': 1,
                        'maximum': 5,
                        'description': 'Optional override for how many following episodes to plan; defaults to parent task max_next.',
                    },
                },
                'required': ['parent_task_id', 'session_id', 'book_key', 'episodes'],
                'additionalProperties': False,
            },
        },
    },
    {
        'type': 'function',
        'function': {
            'name': 'cgs_plan_library_doctor_redrive',
            'description': 'Plan a deterministic redrive payload for a needs_user library-doctor missing-chapters task after cgs_list_book_episodes returns exact episode data.',
            'parameters': {
                'type': 'object',
                'properties': {
                    'parent_task_id': {
                        'type': 'string',
                        'description': 'The needs_user library_doctor parent task_id to map.',
                    },
                    'session_id': {
                        'type': 'string',
                        'description': 'CGS session_id to include in the planned redrive payload.',
                    },
                    'book_key': {
                        'type': 'string',
                        'description': 'CGS book_key from cgs_list_book_episodes for the matching remote book.',
                    },
                    'episodes': {
                        'type': 'array',
                        'items': {
                            'type': 'object',
                            'properties': {
                                'episode_key': {'type': 'string'},
                                'idx': {},
                                'name': {'type': 'string'},
                                'downloaded': {'type': 'boolean'},
                            },
                            'required': ['episode_key', 'idx', 'name'],
                            'additionalProperties': True,
                        },
                        'description': 'Episodes returned by cgs_list_book_episodes for the same book_key.',
                    },
                    'issue_index': {
                        'type': 'integer',
                        'minimum': 0,
                        'description': 'Which library_doctor plan issue to map; defaults to 0.',
                    },
                },
                'required': ['parent_task_id', 'session_id', 'book_key', 'episodes'],
                'additionalProperties': False,
            },
        },
    },
    {
        'type': 'function',
        'function': {
            'name': 'cgs_plan_repair_redrive',
            'description': 'Plan deterministic retry_other_site or retry_split redrive payloads for a needs_user CGS repair task after exact episode identity is known or preserved by the parent task.',
            'parameters': {
                'type': 'object',
                'properties': {
                    'parent_task_id': {
                        'type': 'string',
                        'description': 'The needs_user parent task_id to plan from.',
                    },
                    'session_id': {
                        'type': 'string',
                        'description': 'CGS session_id to include in planned redrive payloads.',
                    },
                    'action': {
                        'type': 'string',
                        'enum': ['retry_other_site', 'retry_split'],
                        'description': 'retry_other_site plans one alternate-source payload; retry_split plans bounded smaller payloads.',
                    },
                    'book_key': {
                        'type': 'string',
                        'description': 'CGS book_key from the alternate or confirmed remote book. Required unless retry_split can reuse parent episode_selections or split_groups is provided.',
                    },
                    'episodes': {
                        'type': 'array',
                        'items': {
                            'type': 'object',
                            'properties': {
                                'episode_key': {'type': 'string'},
                                'idx': {},
                                'name': {'type': 'string'},
                                'downloaded': {'type': 'boolean'},
                            },
                            'required': ['episode_key', 'idx', 'name'],
                            'additionalProperties': True,
                        },
                        'description': 'Episodes returned by cgs_list_book_episodes for the selected book_key; required unless split_groups is provided or retry_split can reuse parent episode_selections.',
                    },
                    'episode_keys': {
                        'type': 'array',
                        'items': {'type': 'string'},
                        'maxItems': 20,
                        'description': 'Exact episode keys selected from episodes. For retry_split, may be omitted only when the parent task preserved exact episode_selections. For retry_other_site, may be omitted only when the parent submit_summary has exact episode_titles for deterministic mapping.',
                    },
                    'split_groups': {
                        'type': 'array',
                        'items': {
                            'type': 'object',
                            'properties': {
                                'book_key': {'type': 'string'},
                                'episode_keys': {
                                    'type': 'array',
                                    'items': {'type': 'string'},
                                    'maxItems': 5,
                                },
                            },
                            'required': ['book_key', 'episode_keys'],
                            'additionalProperties': False,
                        },
                        'description': 'Explicit bounded groups for retry_split. Each group becomes one redrive payload. If omitted with retry_split, the planner may split the parent task exact episode_selections.',
                    },
                    'max_group_size': {
                        'type': 'integer',
                        'minimum': 1,
                        'maximum': 5,
                        'description': 'Maximum episode count per retry_split payload; defaults to 5.',
                    },
                },
                'required': ['parent_task_id', 'session_id', 'action'],
                'additionalProperties': False,
            },
        },
    },
    {
        'type': 'function',
        'function': {
            'name': 'cgs_plan_cross_site_repair',
            'description': 'Select a high-confidence alternate CGS search candidate for a needs_user retry_other_site/retry_split repair task before listing episodes and planning redrive.',
            'parameters': {
                'type': 'object',
                'properties': {
                    'parent_task_id': {
                        'type': 'string',
                        'description': 'The needs_user parent task_id marked with retry_other_site or retry_split.',
                    },
                    'candidates': {
                        'type': 'array',
                        'items': {
                            'type': 'object',
                            'properties': {
                                'book_key': {'type': 'string'},
                                'key': {'type': 'string'},
                                'name': {'type': 'string'},
                                'title': {'type': 'string'},
                                'book': {'type': 'string'},
                                'site': {},
                                'source': {},
                                'artist': {},
                                'author': {},
                            },
                            'additionalProperties': True,
                        },
                        'description': 'Raw books array from cgs_search_books / search_result.books for an alternate site or source.',
                    },
                    'expected_title': {
                        'type': 'string',
                        'description': 'Expected local/original title when the parent task lacks usable book metadata.',
                    },
                    'exclude_book_keys': {
                        'type': 'array',
                        'items': {'type': 'string'},
                        'description': 'Optional extra book keys to exclude from selection.',
                    },
                    'max_candidates': {
                        'type': 'integer',
                        'minimum': 1,
                        'maximum': 10,
                        'description': 'Maximum ranked candidates to return; defaults to 5.',
                    },
                },
                'required': ['parent_task_id', 'candidates'],
                'additionalProperties': False,
            },
        },
    },
    {
        'type': 'function',
        'function': {
            'name': 'cgs_plan_cross_site_episode_mapping',
            'description': 'Plan a validated retry_other_site redrive payload by mapping parent episode targets to exact episodes from the selected alternate CGS book. mapping_proposal may come from a small model, but target_episode_key values must exist in episodes.',
            'parameters': {
                'type': 'object',
                'properties': {
                    'parent_task_id': {
                        'type': 'string',
                        'description': 'The needs_user parent task_id marked retry_other_site.',
                    },
                    'session_id': {
                        'type': 'string',
                        'description': 'CGS session_id to include in the planned redrive payload.',
                    },
                    'book_key': {
                        'type': 'string',
                        'description': 'Selected alternate CGS book_key from cgs_plan_cross_site_repair.',
                    },
                    'episodes': {
                        'type': 'array',
                        'items': {
                            'type': 'object',
                            'properties': {
                                'episode_key': {'type': 'string'},
                                'idx': {},
                                'name': {'type': 'string'},
                                'downloaded': {'type': 'boolean'},
                            },
                            'required': ['episode_key', 'idx', 'name'],
                            'additionalProperties': True,
                        },
                        'description': 'Episodes returned by cgs_list_book_episodes for the selected alternate book_key.',
                    },
                    'mapping_proposal': {
                        'type': 'array',
                        'maxItems': 20,
                        'items': {
                            'type': 'object',
                            'properties': {
                                'source_episode_key': {
                                    'type': 'string',
                                    'description': 'Original parent episode key when available.',
                                },
                                'source_episode_title': {
                                    'type': 'string',
                                    'description': 'Original parent episode title when available.',
                                },
                                'target_episode_key': {
                                    'type': 'string',
                                    'description': 'Episode key from the alternate book episodes list.',
                                },
                                'confidence': {
                                    'type': 'number',
                                    'minimum': 0,
                                    'maximum': 1,
                                    'description': 'Proposal confidence; values below 0.85 are rejected.',
                                },
                                'reason': {
                                    'type': 'string',
                                    'description': 'Short evidence label, for example exact_number or title_match.',
                                },
                            },
                            'required': ['target_episode_key', 'confidence'],
                            'additionalProperties': False,
                        },
                        'description': 'Optional structured mapping proposal. Omit only when parent episode_titles are enough for deterministic mapping.',
                    },
                },
                'required': ['parent_task_id', 'session_id', 'book_key', 'episodes'],
                'additionalProperties': False,
            },
        },
    },
)


class OpenAiToolSet:
    def __init__(self, tools: Any) -> None:
        self._tools = tools

    def names(self) -> set[str]:
        if not isinstance(self._tools, list):
            return set()
        return {name for tool in self._tools if (name := self.name(tool))}

    def without(self, excluded_names: set[str]) -> list[dict[str, Any]]:
        if not isinstance(self._tools, list):
            return []
        return [
            tool
            for tool in self._tools
            if self.name(tool) not in excluded_names
        ]

    def all(self) -> list[dict[str, Any]]:
        return list(self._tools) if isinstance(self._tools, list) else []

    def with_backend_owned(self) -> 'OpenAiToolSet':
        tools = self.all()
        names = self.names()
        for tool in BACKEND_OWNED_OPENAI_TOOLS:
            if self.name(tool) not in names:
                tools.append(tool)
        return OpenAiToolSet(tools)

    def name(self, tool: Any) -> str:
        if not isinstance(tool, dict):
            return ''
        function = tool.get('function')
        if not isinstance(function, dict):
            return ''
        return str(function.get('name') or '').strip()


class McpToolCatalog:
    def __init__(
        self,
        *,
        openai_tools: list[dict[str, Any]],
        tool_names: set[str],
        llm_tools: list[dict[str, Any]],
        llm_tool_names: set[str],
        cached_sites: Any | None,
        required_tool_names: frozenset[str] = REQUIRED_MCP_TOOLS,
        hidden_tool_names: frozenset[str] = DEFAULT_HIDDEN_TOOL_NAMES,
    ) -> None:
        self._openai_tools = list(openai_tools)
        self._tool_names = set(tool_names)
        self._llm_tools = list(llm_tools)
        self._llm_tool_names = set(llm_tool_names)
        self._cached_sites = cached_sites
        self._required_tool_names = required_tool_names
        self._hidden_tool_names = hidden_tool_names

    @property
    def tool_names(self) -> set[str]:
        return set(self._tool_names)

    @property
    def llm_tools(self) -> list[dict[str, Any]]:
        return list(self._llm_tools)

    @property
    def llm_tool_names(self) -> set[str]:
        return set(self._llm_tool_names)

    def require_required_tools(self) -> None:
        missing = self._required_tool_names - self._tool_names
        if not missing:
            return
        if 'cgs_reset_work_state' in missing:
            raise HTTPException(
                502,
                {
                    'code': 'mcp_reset_unavailable',
                    'message': 'CGS MCP surface does not expose cgs_reset_work_state',
                },
            )
        raise HTTPException(
            502,
            {
                'code': 'mcp_required_tool_unavailable',
                'message': f'CGS MCP surface does not expose required tools: {", ".join(sorted(missing))}',
            },
        )

    def cached_sites_context_message(self) -> dict[str, Any] | None:
        if self._cached_sites is None:
            return None
        cached_sites = CachedSitesPromptPayload(self._cached_sites).as_payload()
        return prompt_system_message(
            'cached_sites.md',
            cached_sites_json=json.dumps(cached_sites, ensure_ascii=False, separators=(',', ':'), default=str),
        )


class CachedSitesPromptPayload:
    def __init__(self, value: Any) -> None:
        self._value = value

    def as_payload(self) -> dict[str, Any]:
        sites = self._sites()
        if sites is None:
            return {'sites': []}
        return {'sites': self._compact_site_rows(sites)}

    def _sites(self) -> list[Any] | None:
        structured_sites = self._sites_from_structured_content()
        if structured_sites is not None:
            return structured_sites
        text_sites = self._sites_from_text_content()
        if text_sites is not None:
            return text_sites
        if isinstance(self._value, dict):
            raw_sites = self._value.get('sites')
            if isinstance(raw_sites, list):
                return raw_sites
        return None

    def _sites_from_structured_content(self) -> list[Any] | None:
        if not isinstance(self._value, dict):
            return None
        structured = self._value.get('structuredContent')
        if isinstance(structured, dict) and isinstance(structured.get('sites'), list):
            return structured['sites']
        return None

    def _sites_from_text_content(self) -> list[Any] | None:
        if not isinstance(self._value, dict):
            return None
        content = self._value.get('content')
        if not isinstance(content, list):
            return None
        for block in content:
            if not isinstance(block, dict) or block.get('type') != 'text':
                continue
            try:
                parsed = json.loads(str(block.get('text') or ''))
            except (TypeError, ValueError):
                continue
            if isinstance(parsed, dict) and isinstance(parsed.get('sites'), list):
                return parsed['sites']
        return None

    def _compact_site_rows(self, sites: list[Any]) -> list[dict[str, Any]]:
        rows: list[dict[str, Any]] = []
        for site in sites:
            if not isinstance(site, dict):
                continue
            row: dict[str, Any] = {}
            for key in ('site_index', 'spider_name'):
                value = site.get(key)
                if value is not None:
                    row[key] = value
            if row:
                rows.append(row)
        return rows


class McpToolInventory:
    def __init__(
        self,
        client: Any,
        endpoint_base_url: str,
        required_tool_names: frozenset[str] = REQUIRED_MCP_TOOLS,
    ) -> None:
        self._client = client
        self._endpoint_base_url = endpoint_base_url
        self._required_tool_names = required_tool_names

    async def load(self) -> OpenAiToolSet:
        cached_tools = default_metadata_cache.get('tools', self._endpoint_base_url) if self._endpoint_base_url else None
        cached_tool_names = OpenAiToolSet(cached_tools).names()
        if isinstance(cached_tools, list) and self._required_tool_names.issubset(cached_tool_names):
            return OpenAiToolSet(cached_tools)
        if cached_tools is not None and self._endpoint_base_url:
            default_metadata_cache.invalidate('tools', self._endpoint_base_url)

        tools = await self._client.list_tools()
        openai_tools = McpToolDescriptions(tools).openai_tools()
        if self._endpoint_base_url:
            default_metadata_cache.set('tools', self._endpoint_base_url, openai_tools)
        return OpenAiToolSet(openai_tools)


class CachedSitesContextLoader:
    def __init__(self, client: Any, endpoint_base_url: str, tool_names: set[str]) -> None:
        self._client = client
        self._endpoint_base_url = endpoint_base_url
        self._tool_names = set(tool_names)

    async def load(self) -> Any | None:
        if not self._endpoint_base_url or 'cgs_list_sites' not in self._tool_names:
            return None
        cached_sites = default_metadata_cache.get('sites', self._endpoint_base_url)
        if cached_sites is not None:
            return cached_sites
        result = await self._client.call_tool('cgs_list_sites', {})
        if DEFAULT_RESULT_CODEC.is_error(result):
            return None
        default_metadata_cache.set('sites', self._endpoint_base_url, result)
        return result


class McpToolCatalogLoader:
    def __init__(
        self,
        client: Any,
        endpoint_base_url: str,
        required_tool_names: frozenset[str] = REQUIRED_MCP_TOOLS,
        hidden_tool_names: frozenset[str] = DEFAULT_HIDDEN_TOOL_NAMES,
    ) -> None:
        self._client = client
        self._endpoint_base_url = endpoint_base_url
        self._required_tool_names = required_tool_names
        self._hidden_tool_names = hidden_tool_names

    async def load(self) -> McpToolCatalog:
        tool_set = (await McpToolInventory(
            self._client,
            self._endpoint_base_url,
            self._required_tool_names,
        ).load()).with_backend_owned()
        tool_names = tool_set.names()
        cached_sites = await CachedSitesContextLoader(
            self._client,
            self._endpoint_base_url,
            tool_names,
        ).load()
        llm_tools = tool_set.without(set(self._hidden_tool_names))
        return McpToolCatalog(
            openai_tools=tool_set.all(),
            tool_names=tool_names,
            llm_tools=llm_tools,
            llm_tool_names=OpenAiToolSet(llm_tools).names(),
            cached_sites=cached_sites,
            required_tool_names=self._required_tool_names,
            hidden_tool_names=self._hidden_tool_names,
        )
