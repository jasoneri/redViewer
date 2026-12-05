"""MCP tool-call execution boundary for one CGS agent turn."""

from __future__ import annotations

import json
from types import MappingProxyType
from collections.abc import Mapping
from typing import Any

from agent.candidate_context import CandidateContext
from agent.prompt_context import PromptMessageBuffer
from agent.prompt_templates import render_prompt
from agent.result_codec import McpResultCodec
from agent.submit_summary import SubmitSummaryEnricher
from jobs.cgs_queue import active_cgs_job_queue
from jobs.cgs_cross_site_mapping import plan_cross_site_episode_mapping, plan_cross_site_repair
from jobs.cgs_library_doctor import plan_library_doctor_episode_redrive
from jobs.cgs_reader_mapping import plan_reader_episode_redrive
from jobs.cgs_repair_planner import plan_repair_redrive

_CGS_CANCEL_REASONS = {'user_stop', 'not_interested', 'wrong_book', 'wrong_site', 'storage_limit', 'manual_pause'}


class ToolExecutionOutcome:
    def __init__(self, *, answered_call: dict[str, Any] | None = None) -> None:
        self._answered_call = answered_call
        self._events: list[tuple[str, dict[str, Any]]] = []
        self._submit_summary: dict[str, Any] | None = None
        self._submit_accepted = False
        self._read_progress_after_tool = False

    @classmethod
    def answering(cls, request: 'ToolCallRequest') -> 'ToolExecutionOutcome':
        return cls(answered_call=request.answered_call())

    def add_tool_step(self, request: 'ToolCallRequest', result: dict[str, Any]) -> None:
        self._events.append(request.tool_step(result))

    def add_event(self, event: tuple[str, dict[str, Any]]) -> None:
        self._events.append(event)

    def record_submit_summary(self, summary: dict[str, Any], *, accepted: bool) -> None:
        self._submit_summary = summary
        self._submit_accepted = accepted

    def request_progress_read(self) -> None:
        self._read_progress_after_tool = True

    def retain_answered_call(self, answered_calls: list[dict[str, Any]]) -> None:
        if self._answered_call is not None:
            answered_calls.append(self._answered_call)

    @property
    def events(self) -> tuple[tuple[str, dict[str, Any]], ...]:
        return tuple(self._events)

    @property
    def should_read_progress(self) -> bool:
        return self._read_progress_after_tool

    def apply_submit_state(self, turn_context: Any) -> None:
        if self._submit_summary is not None:
            turn_context.record_submit_result(
                self._submit_summary,
                accepted=self._submit_accepted,
            )


class ToolCallRequest:
    def __init__(self, call: dict[str, Any], allowed_names: set[str]) -> None:
        self._call = call
        self._allowed_names = set(allowed_names)
        function = self._call.get('function') or {}
        self.name = str(function.get('name') or '').strip()
        if self.name not in self._allowed_names:
            raise ValueError(f'LLM requested unknown MCP tool: {self.name}')
        arguments_text = str(function.get('arguments') or '{}')
        arguments = json.loads(arguments_text)
        if not isinstance(arguments, dict):
            raise ValueError(f'MCP tool arguments must be an object: {self.name}')
        self.arguments: Mapping[str, Any] = MappingProxyType(dict(arguments))

    def is_tool(self, name: str) -> bool:
        return self.name == name

    def is_progress_reader(self) -> bool:
        return self.name in {'cgs_submit_books', 'cgs_get_status', 'cgs_get_events'}

    def arguments_copy(self) -> dict[str, Any]:
        return dict(self.arguments)

    def argument(self, key: str) -> Any:
        return self.arguments.get(key)

    def answered_call(self) -> dict[str, Any]:
        return self._call

    def tool_message(self, content: str) -> dict[str, Any]:
        return {
            'role': 'tool',
            'tool_call_id': self._call.get('id') or self.name,
            'name': self.name,
            'content': content,
        }

    def tool_step(self, result: dict[str, Any]) -> tuple[str, dict[str, Any]]:
        return 'tool_step', {'name': self.name, 'arguments': self.arguments_copy(), 'result': result}

    async def call_mcp(self, client: Any) -> Any:
        return await client.call_tool(self.name, self.arguments_copy())


class EpisodeSelectNudgeState:
    def __init__(self) -> None:
        self._count = 0

    def allow_next(self) -> bool:
        self._count += 1
        return self._count <= 2


class SubmitGuardrail:
    def __init__(
        self,
        *,
        request: ToolCallRequest,
        buffer: PromptMessageBuffer,
        candidate_context: CandidateContext,
        result_codec: McpResultCodec,
        nudge_state: EpisodeSelectNudgeState,
    ) -> None:
        self._request = request
        self._buffer = buffer
        self._candidate_context = candidate_context
        self._result_codec = result_codec
        self._nudge_state = nudge_state

    async def evaluate(self) -> ToolExecutionOutcome | None:
        if self._candidate_context.is_preview_mode():
            return self.blocked(
                {
                    'isError': True,
                    'code': 'preview_mode_submit_blocked',
                    'message': 'MCP 预览模式已开启：已阻止 cgs_submit_books，未开始下载。',
                },
            )
        if self._candidate_context.has_active_preferences() and self._candidate_context.has_candidate_books():
            projection_books, projection_decision = await self._candidate_context.preview_books_for_pool()
            projected_keys = {
                str(book.get('book_key') or book.get('key') or '').strip()
                for book in projection_books
            }
            submitted_keys = [
                str(key).strip()
                for key in self._request.argument('book_keys')
                if str(key or '').strip()
            ] if isinstance(self._request.argument('book_keys'), list) else []
            if not projected_keys or any(key not in projected_keys for key in submitted_keys):
                block_message = (
                    projection_decision.get('summary')
                    if isinstance(projection_decision, dict) and projection_decision.get('summary')
                    else '提交候选不在当前偏好投影内，已阻止自动提交。'
                )
                return self.blocked(
                    {
                        'isError': True,
                        'code': 'preference_projection_submit_blocked',
                        'message': block_message,
                        'preference_decision': projection_decision or {},
                    },
                )
        return self.episode_select_nudge()

    def episode_select_nudge(self) -> ToolExecutionOutcome | None:
        episode_selections = self._request.argument('episode_selections')
        episode_select = self._request.argument('episode_select')
        has_exact = isinstance(episode_selections, list) and len(episode_selections) > 0
        has_metric = isinstance(episode_select, dict)
        listed_episodes_this_turn = self._buffer.has_tool_message('cgs_list_book_episodes')
        if not (listed_episodes_this_turn and has_metric and not has_exact):
            return None

        if self._nudge_state.allow_next():
            nudge_text = render_prompt('episode_exact_nudge.md')
            self._buffer.append_tool(self._request.tool_message(nudge_text))
            outcome = ToolExecutionOutcome.answering(self._request)
            outcome.add_tool_step(
                self._request,
                {
                    'text': self._result_codec.truncate(nudge_text),
                    'tool': self._request.name,
                    'tone': 'warn',
                    'blocked': True,
                },
            )
            return outcome

        self._buffer.append_system(render_prompt('episode_mapping_failed.md'))
        return ToolExecutionOutcome()

    def blocked(self, result: dict[str, Any]) -> ToolExecutionOutcome:
        self._buffer.append_tool(self._request.tool_message(json.dumps(result, ensure_ascii=False)))
        outcome = ToolExecutionOutcome.answering(self._request)
        outcome.add_tool_step(self._request, result)
        return outcome


class ToolCallExecutor:
    def __init__(
        self,
        *,
        client: Any,
        candidate_context: CandidateContext,
        llm_tool_names: set[str],
        result_codec: McpResultCodec | None = None,
        nudge_state: EpisodeSelectNudgeState | None = None,
    ) -> None:
        self._client = client
        self._candidate_context = candidate_context
        self._llm_tool_names = llm_tool_names
        self._result_codec = result_codec or McpResultCodec()
        self._nudge_state = nudge_state or EpisodeSelectNudgeState()

    async def execute(
        self,
        call: dict[str, Any],
        messages: PromptMessageBuffer,
    ) -> ToolExecutionOutcome:
        return await ToolCallExecution(
            client=self._client,
            candidate_context=self._candidate_context,
            result_codec=self._result_codec,
            nudge_state=self._nudge_state,
            request=ToolCallRequest(call, self._llm_tool_names),
            buffer=messages,
        ).run()


class ToolCallExecution:
    def __init__(
        self,
        *,
        client: Any,
        candidate_context: CandidateContext,
        result_codec: McpResultCodec,
        nudge_state: EpisodeSelectNudgeState,
        request: ToolCallRequest,
        buffer: PromptMessageBuffer,
    ) -> None:
        self._client = client
        self._candidate_context = candidate_context
        self._result_codec = result_codec
        self._nudge_state = nudge_state
        self._request = request
        self._buffer = buffer

    async def run(self) -> ToolExecutionOutcome:
        if self._request.is_tool('cgs_submit_books'):
            blocked = await SubmitGuardrail(
                request=self._request,
                buffer=self._buffer,
                candidate_context=self._candidate_context,
                result_codec=self._result_codec,
                nudge_state=self._nudge_state,
            ).evaluate()
            if blocked is not None:
                return blocked

        if self._request.is_tool('cgs_list_sites'):
            raise ValueError('cgs_list_sites is backend-owned metadata and is not available as an LLM tool')

        active_queue = active_cgs_job_queue()
        if self._request.is_tool('cgs_queue_status'):
            result = self._cgs_queue_status(active_queue)
        elif self._request.is_tool('cgs_supervisor_triage'):
            result = await self._cgs_supervisor_triage(active_queue)
        elif self._request.is_tool('cgs_inspect_task'):
            result = self._inspect_cgs_task(active_queue)
        elif self._request.is_tool('cgs_watch_task'):
            result = self._watch_cgs_task(active_queue)
        elif self._request.is_tool('cgs_plan_reader_redrive'):
            result = self._plan_reader_redrive(active_queue)
        elif self._request.is_tool('cgs_plan_library_doctor_redrive'):
            result = self._plan_library_doctor_redrive(active_queue)
        elif self._request.is_tool('cgs_plan_repair_redrive'):
            result = self._plan_repair_redrive(active_queue)
        elif self._request.is_tool('cgs_plan_cross_site_repair'):
            result = self._plan_cross_site_repair(active_queue)
        elif self._request.is_tool('cgs_plan_cross_site_episode_mapping'):
            result = self._plan_cross_site_episode_mapping(active_queue)
        elif self._request.is_tool('cgs_cancel_task'):
            result = await self._cancel_cgs_task(active_queue)
        elif self._request.is_tool('cgs_redrive_repair_plan'):
            result = await self._redrive_cgs_repair_plan(active_queue)
        elif self._request.is_tool('cgs_redrive_plan'):
            result = await self._redrive_cgs_plan(active_queue)
        elif self._request.is_tool('cgs_redrive_task'):
            result = await self._redrive_cgs_task(active_queue)
        elif self._request.is_tool('cgs_submit_books') and active_queue is not None:
            result = await active_queue.enqueue_submit(self._request.arguments_copy())
        else:
            result = await self._request.call_mcp(self._client)
        summary = self._result_codec.tool_summary(self._request.name, result)
        search_result: dict[str, Any] | None = None
        if self._request.is_tool('cgs_search_books'):
            search_result = self._candidate_context.record_search_result(result, self._request.arguments_copy())
            if search_result is not None:
                summary['search_result'] = search_result

        self._buffer.append_tool(self._request.tool_message(self._result_codec.text_from_result(result)))
        outcome = ToolExecutionOutcome.answering(self._request)

        if self._request.is_tool('cgs_list_book_episodes'):
            self._candidate_context.record_episode_lookup(result)
        if self._request.is_tool('cgs_submit_books'):
            candidates, episode_lookup = self._candidate_context.submit_display_context()
            enriched_summary = SubmitSummaryEnricher(
                arguments=self._request.arguments_copy(),
                summary=summary,
                candidates=candidates,
                episode_lookup=episode_lookup,
            ).enrich()
            if active_queue is not None and (task_id := enriched_summary.get('task_id')):
                await active_queue.record_submit_summary(str(task_id), enriched_summary)
            submit_rejected = any(enriched_summary.get(key) is False for key in ('submitted', 'success'))
            accepted = not self._result_codec.is_error(result) and not submit_rejected
            outcome.record_submit_summary(enriched_summary, accepted=accepted)
            outcome.add_tool_step(self._request, enriched_summary)
            if accepted:
                if task_id := enriched_summary.get('task_id'):
                    outcome.add_event((
                        'cgs_progress',
                        {
                            'task_id': task_id,
                            'status': enriched_summary.get('status') or 'queued_waiting_cgs',
                            'percent': 0,
                            'summary': enriched_summary.get('message') or '已加入 RV Agent 后台队列',
                            'queued': True,
                        },
                    ))
                return outcome
        else:
            outcome.add_tool_step(self._request, summary)
            if self._request.is_tool('cgs_search_books'):
                projection = await self._candidate_context.project_after_search(self._request.arguments_copy())
                if projection is not None:
                    projection.add_event_to(outcome)
                    projection.append_state_message_to(self._buffer)

        if self._request.is_progress_reader():
            outcome.request_progress_read()
        return outcome

    def _cgs_queue_status(self, active_queue: Any | None) -> dict[str, Any]:
        if active_queue is None:
            return {
                'isError': True,
                'code': 'job_queue_unavailable',
                'message': 'CGS job queue is not active for this agent turn',
            }
        statuses_value = self._request.argument('statuses')
        statuses: set[str] | None = None
        if statuses_value is not None:
            if not isinstance(statuses_value, list):
                return {'isError': True, 'code': 'invalid_payload', 'message': 'statuses must be a list'}
            statuses = {str(status).strip() for status in statuses_value if str(status or '').strip()}
            invalid = statuses - {'queued_waiting_cgs', 'running', 'completed', 'failed', 'cancelled', 'needs_user'}
            if invalid:
                return {
                    'isError': True,
                    'code': 'invalid_payload',
                    'message': f'invalid statuses: {", ".join(sorted(invalid))}',
                }
        raw_limit = self._request.argument('limit')
        try:
            limit = int(raw_limit or 10)
        except (TypeError, ValueError):
            return {'isError': True, 'code': 'invalid_payload', 'message': 'limit must be an integer'}
        if limit < 1 or limit > 50:
            return {'isError': True, 'code': 'invalid_payload', 'message': 'limit must be between 1 and 50'}
        return active_queue.queue_status(statuses=statuses, limit=limit)

    async def _cgs_supervisor_triage(self, active_queue: Any | None) -> dict[str, Any]:
        if active_queue is None:
            return {
                'isError': True,
                'code': 'job_queue_unavailable',
                'message': 'CGS job queue is not active for this agent turn',
            }
        raw_limit = self._request.argument('limit')
        try:
            limit = int(raw_limit or 5)
        except (TypeError, ValueError):
            return {'isError': True, 'code': 'invalid_payload', 'message': 'limit must be an integer'}
        if limit < 1 or limit > 20:
            return {'isError': True, 'code': 'invalid_payload', 'message': 'limit must be between 1 and 20'}
        return await active_queue.supervisor_triage(limit=limit)

    def _inspect_cgs_task(self, active_queue: Any | None) -> dict[str, Any]:
        parsed = self._task_event_cursor(active_queue)
        if parsed.get('success') is not True:
            return parsed
        task_id = str(parsed['task_id'])
        after_event_seq = int(parsed['after_event_seq'])
        snapshot = active_queue.snapshot(task_id)
        events = active_queue.events(task_id, after=after_event_seq)
        if snapshot is None or events is None:
            return {
                'isError': True,
                'code': 'missing_task',
                'message': f'missing CGS task: {task_id}',
                'task_id': task_id,
            }
        return {
            'success': True,
            'task_id': task_id,
            'task': snapshot,
            'events': events,
            'supervisor': active_queue.supervisor_snapshot(),
        }

    def _watch_cgs_task(self, active_queue: Any | None) -> dict[str, Any]:
        parsed = self._task_event_cursor(active_queue)
        if parsed.get('success') is not True:
            return parsed
        task_id = str(parsed['task_id'])
        after_event_seq = int(parsed['after_event_seq'])
        snapshot = active_queue.snapshot(task_id)
        events = active_queue.events(task_id, after=after_event_seq)
        if snapshot is None or events is None:
            return {
                'isError': True,
                'code': 'missing_task',
                'message': f'missing CGS task: {task_id}',
                'task_id': task_id,
            }
        latest_seq = max([after_event_seq, *[int(event.get('seq') or 0) for event in events]])
        return {
            'success': True,
            'task_id': task_id,
            'status': snapshot.get('status'),
            'progress': snapshot.get('progress'),
            'event_count': snapshot.get('event_count'),
            'after_event_seq': after_event_seq,
            'next_event_seq': latest_seq,
            'events': events,
            'supervisor': active_queue.supervisor_snapshot(),
        }

    def _task_event_cursor(self, active_queue: Any | None) -> dict[str, Any]:
        if active_queue is None:
            return {
                'isError': True,
                'code': 'job_queue_unavailable',
                'message': 'CGS job queue is not active for this agent turn',
            }
        task_id = str(self._request.argument('task_id') or '').strip()
        if not task_id:
            return {
                'isError': True,
                'code': 'invalid_payload',
                'message': 'task_id is required',
            }
        raw_after = self._request.argument('after_event_seq')
        try:
            after_event_seq = int(raw_after or 0)
        except (TypeError, ValueError):
            return {
                'isError': True,
                'code': 'invalid_payload',
                'message': 'after_event_seq must be an integer',
            }
        if after_event_seq < 0:
            return {
                'isError': True,
                'code': 'invalid_payload',
                'message': 'after_event_seq must be >= 0',
            }
        return {'success': True, 'task_id': task_id, 'after_event_seq': after_event_seq}

    def _plan_reader_redrive(self, active_queue: Any | None) -> dict[str, Any]:
        if active_queue is None:
            return {
                'isError': True,
                'code': 'job_queue_unavailable',
                'message': 'CGS job queue is not active for this agent turn',
            }
        parent_task_id = str(self._request.argument('parent_task_id') or '').strip()
        session_id = str(self._request.argument('session_id') or '').strip()
        book_key = str(self._request.argument('book_key') or '').strip()
        if not parent_task_id:
            return {'isError': True, 'code': 'invalid_payload', 'message': 'parent_task_id is required'}
        if not session_id:
            return {'isError': True, 'code': 'invalid_payload', 'message': 'session_id is required'}
        if not book_key:
            return {'isError': True, 'code': 'invalid_payload', 'message': 'book_key is required'}

        parent = active_queue.snapshot(parent_task_id)
        if parent is None:
            return {
                'isError': True,
                'code': 'missing_task',
                'message': f'missing CGS task: {parent_task_id}',
                'parent_task_id': parent_task_id,
            }
        if parent.get('status') != 'needs_user':
            return {
                'isError': True,
                'code': 'redrive_not_allowed',
                'message': 'Only needs_user CGS reader tasks can be planned for redrive',
                'parent': parent,
            }
        payload = parent.get('payload')
        if not isinstance(payload, dict) or payload.get('source') != 'reader_completed':
            return {
                'isError': True,
                'code': 'not_reader_completed_task',
                'message': 'Parent task is not a reader_completed mapping task',
                'parent': parent,
            }
        completed_ep = str(payload.get('ep') or '').strip()
        if not completed_ep:
            return {'isError': True, 'code': 'missing_completed_episode', 'message': 'Parent reader task has no completed ep'}

        return plan_reader_episode_redrive(
            parent_task_id=parent_task_id,
            parent_payload=payload,
            session_id=session_id,
            book_key=book_key,
            episodes=self._request.argument('episodes'),
            max_next=self._request.argument('max_next'),
        )

    def _plan_library_doctor_redrive(self, active_queue: Any | None) -> dict[str, Any]:
        if active_queue is None:
            return {
                'isError': True,
                'code': 'job_queue_unavailable',
                'message': 'CGS job queue is not active for this agent turn',
            }
        parent_task_id = str(self._request.argument('parent_task_id') or '').strip()
        session_id = str(self._request.argument('session_id') or '').strip()
        book_key = str(self._request.argument('book_key') or '').strip()
        if not parent_task_id:
            return {'isError': True, 'code': 'invalid_payload', 'message': 'parent_task_id is required'}
        if not session_id:
            return {'isError': True, 'code': 'invalid_payload', 'message': 'session_id is required'}
        if not book_key:
            return {'isError': True, 'code': 'invalid_payload', 'message': 'book_key is required'}

        parent = active_queue.snapshot(parent_task_id)
        if parent is None:
            return {
                'isError': True,
                'code': 'missing_task',
                'message': f'missing CGS task: {parent_task_id}',
                'parent_task_id': parent_task_id,
            }
        if parent.get('status') != 'needs_user':
            return {
                'isError': True,
                'code': 'redrive_not_allowed',
                'message': 'Only needs_user CGS library doctor tasks can be planned for redrive',
                'parent': parent,
            }
        payload = parent.get('payload')
        if not isinstance(payload, dict) or payload.get('source') != 'library_doctor':
            return {
                'isError': True,
                'code': 'not_library_doctor_task',
                'message': 'Parent task is not a library_doctor repair-plan task',
                'parent': parent,
            }
        return plan_library_doctor_episode_redrive(
            parent_task_id=parent_task_id,
            parent_payload=payload,
            session_id=session_id,
            book_key=book_key,
            episodes=self._request.argument('episodes'),
            issue_index=self._request.argument('issue_index'),
        )

    def _plan_repair_redrive(self, active_queue: Any | None) -> dict[str, Any]:
        if active_queue is None:
            return {
                'isError': True,
                'code': 'job_queue_unavailable',
                'message': 'CGS job queue is not active for this agent turn',
            }
        parent_task_id = str(self._request.argument('parent_task_id') or '').strip()
        session_id = str(self._request.argument('session_id') or '').strip()
        action = str(self._request.argument('action') or '').strip()
        book_key = str(self._request.argument('book_key') or '').strip()
        if not parent_task_id:
            return {'isError': True, 'code': 'invalid_payload', 'message': 'parent_task_id is required'}
        if not session_id:
            return {'isError': True, 'code': 'invalid_payload', 'message': 'session_id is required'}
        if not action:
            return {'isError': True, 'code': 'invalid_payload', 'message': 'action is required'}
        parent = active_queue.snapshot(parent_task_id)
        if parent is None:
            return {
                'isError': True,
                'code': 'missing_task',
                'message': f'missing CGS task: {parent_task_id}',
                'parent_task_id': parent_task_id,
            }
        return plan_repair_redrive(
            parent_task_id=parent_task_id,
            parent_snapshot=parent,
            session_id=session_id,
            action=action,
            book_key=book_key,
            episodes=self._request.argument('episodes'),
            episode_keys=self._request.argument('episode_keys'),
            split_groups=self._request.argument('split_groups'),
            max_group_size=self._request.argument('max_group_size'),
        )

    def _plan_cross_site_repair(self, active_queue: Any | None) -> dict[str, Any]:
        if active_queue is None:
            return {
                'isError': True,
                'code': 'job_queue_unavailable',
                'message': 'CGS job queue is not active for this agent turn',
            }
        parent_task_id = str(self._request.argument('parent_task_id') or '').strip()
        if not parent_task_id:
            return {'isError': True, 'code': 'invalid_payload', 'message': 'parent_task_id is required'}
        parent = active_queue.snapshot(parent_task_id)
        if parent is None:
            return {
                'isError': True,
                'code': 'missing_task',
                'message': f'missing CGS task: {parent_task_id}',
                'parent_task_id': parent_task_id,
            }
        return plan_cross_site_repair(
            parent_task_id=parent_task_id,
            parent_snapshot=parent,
            candidates=self._request.argument('candidates'),
            expected_title=self._request.argument('expected_title'),
            exclude_book_keys=self._request.argument('exclude_book_keys'),
            max_candidates=self._request.argument('max_candidates'),
        )

    def _plan_cross_site_episode_mapping(self, active_queue: Any | None) -> dict[str, Any]:
        if active_queue is None:
            return {
                'isError': True,
                'code': 'job_queue_unavailable',
                'message': 'CGS job queue is not active for this agent turn',
            }
        parent_task_id = str(self._request.argument('parent_task_id') or '').strip()
        session_id = str(self._request.argument('session_id') or '').strip()
        book_key = str(self._request.argument('book_key') or '').strip()
        if not parent_task_id:
            return {'isError': True, 'code': 'invalid_payload', 'message': 'parent_task_id is required'}
        if not session_id:
            return {'isError': True, 'code': 'invalid_payload', 'message': 'session_id is required'}
        if not book_key:
            return {'isError': True, 'code': 'invalid_payload', 'message': 'book_key is required'}
        parent = active_queue.snapshot(parent_task_id)
        if parent is None:
            return {
                'isError': True,
                'code': 'missing_task',
                'message': f'missing CGS task: {parent_task_id}',
                'parent_task_id': parent_task_id,
            }
        return plan_cross_site_episode_mapping(
            parent_task_id=parent_task_id,
            parent_snapshot=parent,
            session_id=session_id,
            book_key=book_key,
            episodes=self._request.argument('episodes'),
            mapping_proposal=self._request.argument('mapping_proposal'),
        )

    async def _cancel_cgs_task(self, active_queue: Any | None) -> dict[str, Any]:
        if active_queue is None:
            return {
                'isError': True,
                'code': 'job_queue_unavailable',
                'message': 'CGS job queue is not active for this agent turn',
            }
        task_id = str(self._request.argument('task_id') or '').strip()
        if not task_id:
            return {'isError': True, 'code': 'invalid_payload', 'message': 'task_id is required'}
        reason = str(self._request.argument('reason') or 'user_stop').strip() or 'user_stop'
        if reason not in _CGS_CANCEL_REASONS:
            return {
                'isError': True,
                'code': 'invalid_cancel_reason',
                'message': f'invalid cancel reason: {reason}',
                'task_id': task_id,
            }
        message = str(self._request.argument('message') or '').strip()
        if len(message) > 200:
            return {
                'isError': True,
                'code': 'invalid_payload',
                'message': 'message must be at most 200 characters',
                'task_id': task_id,
            }
        remember_value = self._request.argument('remember')
        if remember_value is None:
            remember = True
        elif isinstance(remember_value, bool):
            remember = remember_value
        else:
            return {
                'isError': True,
                'code': 'invalid_payload',
                'message': 'remember must be a boolean',
                'task_id': task_id,
            }
        snapshot = await active_queue.cancel(task_id, reason=reason, message=message, remember=remember)
        if snapshot is None:
            return {
                'isError': True,
                'code': 'missing_task',
                'message': f'missing CGS task: {task_id}',
                'task_id': task_id,
            }
        return {
            'success': True,
            'task_id': task_id,
            'status': snapshot.get('status'),
            'reason': reason,
            'remember': remember,
            'task': snapshot,
        }

    async def _redrive_cgs_task(self, active_queue: Any | None) -> dict[str, Any]:
        if active_queue is None:
            return {
                'isError': True,
                'code': 'job_queue_unavailable',
                'message': 'CGS job queue is not active for this agent turn',
            }
        parent_task_id = str(self._request.argument('parent_task_id') or '').strip()
        session_id = str(self._request.argument('session_id') or '').strip()
        if not parent_task_id:
            return {'isError': True, 'code': 'invalid_payload', 'message': 'parent_task_id is required'}
        if not session_id:
            return {'isError': True, 'code': 'invalid_payload', 'message': 'session_id is required'}
        payload_result = self._redrive_payload(session_id)
        if payload_result.get('isError'):
            return payload_result
        result = await active_queue.redrive_needs_user(
            parent_task_id,
            payload_result,
            reason=str(self._request.argument('reason') or 'agent_redrive').strip() or 'agent_redrive',
        )
        if result is None:
            return {
                'isError': True,
                'code': 'missing_task',
                'message': f'missing CGS task: {parent_task_id}',
                'parent_task_id': parent_task_id,
            }
        if result.get('accepted') is not True:
            return {
                'isError': True,
                'code': result.get('code') or 'redrive_not_allowed',
                'message': result.get('message') or 'CGS task redrive was not accepted',
                'parent': result.get('parent'),
            }
        return result

    async def _redrive_cgs_plan(self, active_queue: Any | None) -> dict[str, Any]:
        if active_queue is None:
            return {
                'isError': True,
                'code': 'job_queue_unavailable',
                'message': 'CGS job queue is not active for this agent turn',
            }
        parent_task_id = str(self._request.argument('parent_task_id') or '').strip()
        if not parent_task_id:
            return {'isError': True, 'code': 'invalid_payload', 'message': 'parent_task_id is required'}
        payloads_result = self._redrive_payloads_argument()
        if isinstance(payloads_result, dict) and payloads_result.get('isError'):
            return payloads_result
        result = await active_queue.redrive_many_needs_user(
            parent_task_id,
            payloads_result,
            reason=str(self._request.argument('reason') or 'agent_redrive_plan').strip() or 'agent_redrive_plan',
        )
        if result is None:
            return {
                'isError': True,
                'code': 'missing_task',
                'message': f'missing CGS task: {parent_task_id}',
                'parent_task_id': parent_task_id,
            }
        if result.get('accepted') is not True:
            return {
                'isError': True,
                'code': result.get('code') or 'redrive_not_allowed',
                'message': result.get('message') or 'CGS redrive plan was not accepted',
                'parent': result.get('parent'),
            }
        return result

    async def _redrive_cgs_repair_plan(self, active_queue: Any | None) -> dict[str, Any]:
        if active_queue is None:
            return {
                'isError': True,
                'code': 'job_queue_unavailable',
                'message': 'CGS job queue is not active for this agent turn',
            }
        parent_task_id = str(self._request.argument('parent_task_id') or '').strip()
        if not parent_task_id:
            return {'isError': True, 'code': 'invalid_payload', 'message': 'parent_task_id is required'}
        approve_model_proposal = self._request.argument('approve_model_proposal')
        if not isinstance(approve_model_proposal, bool):
            return {
                'isError': True,
                'code': 'invalid_payload',
                'message': 'approve_model_proposal must be a boolean',
                'parent_task_id': parent_task_id,
            }
        result = await active_queue.redrive_repair_plan(
            parent_task_id,
            reason=str(self._request.argument('reason') or 'agent_approved_repair_plan_redrive').strip()
            or 'agent_approved_repair_plan_redrive',
            approved_by=str(self._request.argument('approved_by') or 'rv_agent').strip() or 'rv_agent',
            approve_model_proposal=approve_model_proposal,
        )
        if result is None:
            return {
                'isError': True,
                'code': 'missing_task',
                'message': f'missing CGS task: {parent_task_id}',
                'parent_task_id': parent_task_id,
            }
        if result.get('accepted') is not True:
            return {
                'isError': True,
                'code': result.get('code') or 'redrive_not_allowed',
                'message': result.get('message') or 'CGS repair plan redrive was not accepted',
                'parent': result.get('parent'),
            }
        return result

    def _redrive_payload(self, session_id: str) -> dict[str, Any]:
        book_keys = self._string_list_argument('book_keys')
        episode_selections_result = self._episode_selections_argument()
        if isinstance(episode_selections_result, dict) and episode_selections_result.get('isError'):
            return episode_selections_result
        episode_selections = episode_selections_result
        if not book_keys and not episode_selections:
            return {
                'isError': True,
                'code': 'invalid_payload',
                'message': 'book_keys or episode_selections must not be empty',
            }
        payload: dict[str, Any] = {'session_id': session_id, 'book_keys': book_keys}
        if episode_selections:
            payload['episode_selections'] = episode_selections
        episode_select = self._request.argument('episode_select')
        if isinstance(episode_select, dict):
            payload['episode_select'] = dict(episode_select)
        return payload

    def _redrive_payloads_argument(self) -> list[dict[str, Any]] | dict[str, Any]:
        value = self._request.argument('redrive_payloads')
        if not isinstance(value, list):
            return {'isError': True, 'code': 'invalid_payload', 'message': 'redrive_payloads must be a list'}
        if not value:
            return {'isError': True, 'code': 'invalid_payload', 'message': 'redrive_payloads must not be empty'}
        if len(value) > 20:
            return {'isError': True, 'code': 'invalid_payload', 'message': 'redrive_payloads must include at most 20 items'}
        payloads: list[dict[str, Any]] = []
        for index, item in enumerate(value):
            if not isinstance(item, dict):
                return {
                    'isError': True,
                    'code': 'invalid_payload',
                    'message': 'redrive_payloads items must be objects',
                    'index': index,
                }
            payload = self._redrive_payload_from_mapping(item)
            if payload.get('isError'):
                payload['index'] = index
                return payload
            payloads.append(payload)
        return payloads

    def _redrive_payload_from_mapping(self, value: dict[str, Any]) -> dict[str, Any]:
        session_id = str(value.get('session_id') or '').strip()
        if not session_id:
            return {'isError': True, 'code': 'invalid_payload', 'message': 'redrive payload session_id is required'}
        book_keys = self._string_list_value(value.get('book_keys'))
        episode_selections_result = self._episode_selections_value(value.get('episode_selections'))
        if isinstance(episode_selections_result, dict) and episode_selections_result.get('isError'):
            return episode_selections_result
        episode_selections = episode_selections_result
        if not book_keys and not episode_selections:
            return {
                'isError': True,
                'code': 'invalid_payload',
                'message': 'redrive payload book_keys or episode_selections must not be empty',
            }
        payload: dict[str, Any] = {'session_id': session_id, 'book_keys': book_keys}
        if episode_selections:
            payload['episode_selections'] = episode_selections
        episode_select = value.get('episode_select')
        if isinstance(episode_select, dict):
            payload['episode_select'] = dict(episode_select)
        return payload

    def _string_list_argument(self, key: str) -> list[str]:
        return self._string_list_value(self._request.argument(key))

    def _string_list_value(self, value: Any) -> list[str]:
        if not isinstance(value, list):
            return []
        return [str(item).strip() for item in value if str(item or '').strip()]

    def _episode_selections_argument(self) -> list[dict[str, Any]] | dict[str, Any]:
        return self._episode_selections_value(self._request.argument('episode_selections'))

    def _episode_selections_value(self, value: Any) -> list[dict[str, Any]] | dict[str, Any]:
        if not isinstance(value, list):
            return []
        selections: list[dict[str, Any]] = []
        for item in value:
            if not isinstance(item, dict):
                return {
                    'isError': True,
                    'code': 'invalid_payload',
                    'message': 'episode_selections items must be objects',
                }
            book_key = str(item.get('book_key') or '').strip()
            episode_keys_raw = item.get('episode_keys')
            episode_keys = [
                str(key).strip()
                for key in episode_keys_raw
                if str(key or '').strip()
            ] if isinstance(episode_keys_raw, list) else []
            if not book_key or not episode_keys:
                return {
                    'isError': True,
                    'code': 'invalid_payload',
                    'message': 'episode_selections items must include book_key and episode_keys',
                }
            selections.append({'book_key': book_key, 'episode_keys': episode_keys})
        return selections
