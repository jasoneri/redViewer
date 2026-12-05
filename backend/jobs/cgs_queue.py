"""In-process CGS submit queue owned by rv-backend."""

from __future__ import annotations

import asyncio
from contextvars import ContextVar, Token
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Any, Literal
from uuid import uuid4

from agent.progress_monitor import CgsMonitorCompletionItem, CgsMonitorProgressItem, CgsProgressMonitor
from core.logging import get_logger
from jobs.cgs_store import CgsJobStore

CgsTaskStatus = Literal['queued_waiting_cgs', 'running', 'completed', 'failed', 'cancelled', 'needs_user']
CgsSubmitter = Callable[[dict[str, Any]], Awaitable[dict[str, Any]]]
CgsProgressReader = Callable[[], Awaitable[tuple[Any, Any]]]
CgsIdleMaintenance = Callable[[], Awaitable[list[dict[str, Any]]]]
CgsRepairPlanner = Callable[[dict[str, Any]], Awaitable[dict[str, Any] | None]]

_MONITOR_POLL_LIMIT = 600
_CGS_BUSY_RETRY_SECONDS = 1.2
_DEFAULT_REAPER_MAX_RETRIES = 1
_DEFAULT_SUPERVISOR_INTERVAL_SECONDS = 60.0
_DEFAULT_RUNNING_LEASE_SECONDS = 15 * 60.0
_DEFAULT_SUPERVISOR_BACKPRESSURE_COOLDOWN_SECONDS = 30.0
_TERMINAL_STATUSES = {'completed', 'failed', 'cancelled', 'needs_user'}
_PERMANENT_FAILURE_CODES = {
    'chapters_required',
    'episodes_not_loaded',
    'invalid_episode_key',
    'invalid_payload',
    'mcp_reset_unavailable',
    'protocol_invalid',
}


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec='milliseconds')


@dataclass
class CgsQueuedTask:
    task_id: str
    payload: dict[str, Any]
    submitter: CgsSubmitter = field(repr=False)
    progress_reader: CgsProgressReader = field(repr=False)
    status: CgsTaskStatus = 'queued_waiting_cgs'
    created_at: str = field(default_factory=_utc_now)
    updated_at: str = field(default_factory=_utc_now)
    cgs_job_id: str = ''
    submit_result: dict[str, Any] | None = None
    submit_summary: dict[str, Any] | None = None
    progress: dict[str, Any] | None = None
    monitor_result: dict[str, Any] | None = None
    final_event: dict[str, Any] | None = None
    error: dict[str, Any] | None = None
    retry_count: int = 0
    max_retries: int = _DEFAULT_REAPER_MAX_RETRIES
    next_retry_at: str | None = None
    reaper_decision: dict[str, Any] | None = None
    parent_task_id: str = ''
    dlq: dict[str, Any] | None = None
    events: list[dict[str, Any]] = field(default_factory=list)

    def add_event(self, phase: str, **payload: Any) -> None:
        event = {
            'seq': len(self.events) + 1,
            'timestamp': _utc_now(),
            'task_id': self.task_id,
            'phase': phase,
            **payload,
        }
        self.events.append(event)
        self.updated_at = event['timestamp']

    def snapshot(self) -> dict[str, Any]:
        return {
            'task_id': self.task_id,
            'status': self.status,
            'created_at': self.created_at,
            'updated_at': self.updated_at,
            'cgs_job_id': self.cgs_job_id,
            'payload': dict(self.payload),
            'submit_result': self.submit_result,
            'submit_summary': self.submit_summary,
            'progress': self.progress,
            'monitor_result': self.monitor_result,
            'final_event': self.final_event,
            'error': self.error,
            'retry_count': self.retry_count,
            'max_retries': self.max_retries,
            'next_retry_at': self.next_retry_at,
            'reaper_decision': self.reaper_decision,
            'parent_task_id': self.parent_task_id,
            'dlq': self.dlq,
            'submit_pressure': self.submit_pressure(),
            'recovery_hint': self.recovery_hint(),
            'event_count': len(self.events),
        }

    def submit_pressure(self) -> dict[str, Any] | None:
        for event in reversed(self.events):
            phase = str(event.get('phase') or '')
            code = str(event.get('code') or '').strip()
            if phase not in {'queued_waiting_cgs', 'cgs_queue_backpressure'}:
                continue
            if code not in {'job_running', 'queue_full'}:
                continue
            pressure: dict[str, Any] = {
                'code': code,
                'phase': phase,
                'event_seq': int(event.get('seq') or 0),
                'timestamp': event.get('timestamp') or '',
            }
            message = str(event.get('message') or '').strip()
            if message:
                pressure['message'] = message
            retry_after_seconds = event.get('retry_after_seconds')
            if isinstance(retry_after_seconds, (int, float)):
                pressure['retry_after_seconds'] = retry_after_seconds
            for key in (
                'http_status_code',
                'queued_count',
                'queue_capacity',
                'queue_available',
                'queue_position',
                'upstream_retry_after_seconds',
            ):
                value = event.get(key)
                if isinstance(value, (int, float)):
                    pressure[key] = value
            return pressure
        return None

    def recovery_hint(self) -> dict[str, Any]:
        payload_source = str(self.payload.get('source') or '').strip()
        dlq = self.dlq or {}
        reason = str(dlq.get('reason') or (self.error or {}).get('code') or '').strip()
        submit_pressure = self.submit_pressure()
        hint: dict[str, Any] = {
            'status': self.status,
            'source': payload_source,
            'reason': reason,
            'action': 'none',
            'summary': '后台队列',
            'next_step': '',
            'requires_agent': False,
        }
        if self.status == 'queued_waiting_cgs':
            hint.update({
                'action': 'wait',
                'summary': '等待后台队列调度',
                'next_step': 'RV Agent 会在 CGS 空闲后继续处理。',
            })
            if submit_pressure and submit_pressure.get('code') == 'queue_full':
                hint.update({
                    'summary': 'CGS 队列背压等待中',
                    'next_step': '先查看队列状态或等待重试；不要重新提交相同下载。',
                    'submit_pressure': submit_pressure,
                })
            elif submit_pressure and submit_pressure.get('code') == 'job_running':
                hint.update({
                    'summary': 'CGS 正忙等待重试',
                    'next_step': '后台队列会在 CGS 空闲后继续；无需重新提交。',
                    'submit_pressure': submit_pressure,
                })
        elif self.status == 'running':
            hint.update({
                'action': 'wait',
                'summary': '正在后台执行',
                'next_step': '继续观察进度；无需重新提交。',
            })
        elif self.status == 'completed':
            hint.update({
                'summary': '后台任务已完成',
                'next_step': '可在书架或任务事件中确认结果。',
            })
        elif self.status == 'cancelled':
            remembered = bool(dlq.get('remember'))
            cancel_reason = str(dlq.get('reason') or 'user_stop')
            hint.update({
                'summary': '任务已取消',
                'reason': cancel_reason,
                'next_step': '需要恢复时重新发起 RV Agent 指令。',
            })
            if remembered and cancel_reason in {'not_interested', 'manual_pause'}:
                hint['summary'] = '已按偏好停止'
                hint['next_step'] = '后续自动触发会参考这次选择。'
        elif self.status == 'failed':
            hint.update({
                'action': 'inspect_failure',
                'summary': '后台任务失败',
                'next_step': '交给 RV Agent 先检查错误和事件，再决定等待 supervisor、取消或重新规划。',
                'requires_agent': True,
            })
            if dlq.get('action') == 'retry_other_site':
                hint.update({
                    'action': 'plan_cross_site_repair',
                    'summary': '后台任务需要换源修复',
                    'next_step': '交给 RV Agent：先搜索候选站点并确认远端书，再列出精确章节生成 redrive。',
                })
            elif dlq.get('action') == 'retry_split':
                hint.update({
                    'action': 'plan_repair_redrive',
                    'summary': '后台任务需要重新规划修复',
                    'next_step': '交给 RV Agent：把精确章节拆成小批次，再用 repair planner 生成 redrive。',
                })
        elif self.status == 'needs_user':
            hint.update({
                'action': 'agent_mapping',
                'summary': '任务需要 RV Agent 处理',
                'next_step': '交给 RV Agent 先 inspect，再按 planner 生成精确 redrive。',
                'requires_agent': True,
            })
            if payload_source == 'reader_completed':
                hint.update({
                    'action': 'plan_reader_redrive',
                    'summary': '读完后续章节需要映射',
                    'next_step': '交给 RV Agent：列出远端章节后用 reader planner 生成补后续话任务。',
                })
            elif payload_source == 'library_doctor':
                hint.update({
                    'action': 'plan_library_doctor_redrive',
                    'summary': '书库缺章修复计划待确认',
                    'next_step': '交给 RV Agent：匹配远端章节后生成精确补章任务。',
                })
            elif dlq.get('action') == 'retry_other_site':
                hint.update({
                    'action': 'plan_cross_site_repair',
                    'summary': '换源修复任务待规划',
                    'next_step': '交给 RV Agent：搜索候选站点后用 cross-site planner 确认远端书，再列精确章节生成 redrive。',
                })
            elif dlq.get('action') == 'retry_split':
                hint.update({
                    'action': 'plan_repair_redrive',
                    'summary': '修复任务待规划',
                    'next_step': '交给 RV Agent：确认精确章节后，用 repair planner 规划拆分重试。',
                })
        child_ids = dlq.get('redrive_child_task_ids')
        if isinstance(child_ids, list) and child_ids:
            hint['redrive_child_task_ids'] = list(child_ids)
            hint.update({
                'action': 'redrive_submitted',
                'summary': '换源修复任务已重投',
                'next_step': 'RV Agent 会继续跟踪子任务进度；需要详情时 inspect 子任务。',
                'requires_agent': False,
            })
        elif isinstance(dlq.get('auto_redrive_error'), dict):
            hint.update({
                'action': 'inspect_auto_redrive_error',
                'summary': '自动换源重投失败',
                'next_step': '交给 RV Agent：查看 auto_redrive_error 后决定重新规划或手动 redrive。',
                'requires_agent': True,
                'auto_redrive_error': dlq['auto_redrive_error'],
            })
        elif isinstance(dlq.get('auto_redrive_blocked'), dict):
            hint.update({
                'action': 'redrive_planned',
                'summary': '换源修复计划已生成，等待复核',
                'next_step': '交给 RV Agent：查看 auto_redrive_blocked 后复核 repair_plan；确认后执行 repair-plan redrive。',
                'requires_agent': True,
                'repair_plan_ready': True,
                'auto_redrive_blocked': dlq['auto_redrive_blocked'],
            })
        elif isinstance(dlq.get('repair_plan'), dict):
            hint.update({
                'action': 'redrive_planned',
                'summary': '换源修复计划已生成',
                'next_step': '交给 RV Agent：inspect 后复核 repair_plan；确认后执行 repair-plan redrive。',
                'requires_agent': True,
                'repair_plan_ready': True,
            })
        elif isinstance(dlq.get('repair_plan_error'), dict):
            hint.update({
                'action': 'plan_cross_site_repair',
                'summary': '自动换源修复计划失败',
                'next_step': '交给 RV Agent：查看 repair_plan_error，展示候选或请求用户确认后重新规划。',
                'requires_agent': True,
                'repair_plan_error': dlq['repair_plan_error'],
            })
        if self.parent_task_id:
            hint['parent_task_id'] = self.parent_task_id
        return hint


async def _unconfigured_submitter(_payload: dict[str, Any]) -> dict[str, Any]:
    raise RuntimeError('CGS job queue submitter is not configured')


async def _unconfigured_progress_reader() -> tuple[Any, Any]:
    raise RuntimeError('CGS job queue progress reader is not configured')


class CgsJobQueue:
    def __init__(self, *, store: CgsJobStore | None = None) -> None:
        self._submitter: CgsSubmitter | None = None
        self._progress_reader: CgsProgressReader | None = None
        self._idle_maintenance: CgsIdleMaintenance | None = None
        self._repair_planner: CgsRepairPlanner | None = None
        self._auto_redrive_repair_plans = False
        self._store: CgsJobStore | None = None
        self._queue: asyncio.Queue[str] | None = None
        self._worker: asyncio.Task[None] | None = None
        self._supervisor: asyncio.Task[None] | None = None
        self._loop: asyncio.AbstractEventLoop | None = None
        self._queued_task_ids: set[str] = set()
        self._active_task_ids: set[str] = set()
        self._tasks: dict[str, CgsQueuedTask] = {}
        self._supervisor_interval_seconds = _DEFAULT_SUPERVISOR_INTERVAL_SECONDS
        self._running_lease_seconds = _DEFAULT_RUNNING_LEASE_SECONDS
        self._supervisor_backpressure_base_cooldown_seconds = _DEFAULT_SUPERVISOR_BACKPRESSURE_COOLDOWN_SECONDS
        self._supervisor_last_started_at: str | None = None
        self._supervisor_last_run_at: str | None = None
        self._supervisor_last_error: dict[str, str] | None = None
        self._supervisor_last_decisions: list[dict[str, Any]] = []
        self._supervisor_last_triage: dict[str, Any] | None = None
        self._supervisor_last_autonomous_actions: list[dict[str, Any]] = []
        self._logger = get_logger()
        if store is not None:
            self.set_store(store)

    def set_store(self, store: CgsJobStore) -> None:
        if self._store is not None and self._store.db_path == store.db_path:
            self._load_store_tasks()
            return
        self._store = store
        self._load_store_tasks()

    def configure(
        self,
        *,
        submitter: CgsSubmitter,
        progress_reader: CgsProgressReader,
        idle_maintenance: CgsIdleMaintenance | None = None,
        repair_planner: CgsRepairPlanner | None = None,
        auto_redrive_repair_plans: bool = False,
        running_lease_seconds: float | None = None,
        supervisor_backpressure_cooldown_seconds: float | None = None,
        store: CgsJobStore | None = None,
    ) -> None:
        if store is not None:
            self.set_store(store)
        self._submitter = submitter
        self._progress_reader = progress_reader
        self._idle_maintenance = idle_maintenance
        self._repair_planner = repair_planner
        self._auto_redrive_repair_plans = auto_redrive_repair_plans
        if running_lease_seconds is not None:
            if running_lease_seconds <= 0:
                raise ValueError('running_lease_seconds must be positive')
            self._running_lease_seconds = float(running_lease_seconds)
        if supervisor_backpressure_cooldown_seconds is not None:
            if supervisor_backpressure_cooldown_seconds <= 0:
                raise ValueError('supervisor_backpressure_cooldown_seconds must be positive')
            self._supervisor_backpressure_base_cooldown_seconds = float(supervisor_backpressure_cooldown_seconds)
        for task in self._tasks.values():
            if task.status not in _TERMINAL_STATUSES:
                task.submitter = submitter
                task.progress_reader = progress_reader
        try:
            asyncio.get_running_loop()
        except RuntimeError:
            return
        else:
            self._enqueue_pending_tasks()

    def start_supervisor(self, *, interval_seconds: float = _DEFAULT_SUPERVISOR_INTERVAL_SECONDS) -> dict[str, Any]:
        loop = asyncio.get_running_loop()
        self._supervisor_interval_seconds = interval_seconds
        if self._loop is not None and self._loop is not loop:
            self._queue = None
            self._worker = None
            self._supervisor = None
        self._ensure_worker()
        if self._supervisor is None or self._supervisor.done():
            self._supervisor_last_started_at = _utc_now()
            self._supervisor = loop.create_task(self._run_supervisor(), name='rv-cgs-job-supervisor')
        return self.supervisor_snapshot()

    def stop_supervisor(self) -> dict[str, Any]:
        if self._supervisor is not None and not self._supervisor.done():
            self._supervisor.cancel()
        self._supervisor = None
        return self.supervisor_snapshot()

    def supervisor_snapshot(self) -> dict[str, Any]:
        running = self._supervisor is not None and not self._supervisor.done()
        return {
            'enabled': self._supervisor is not None,
            'running': running,
            'interval_seconds': self._supervisor_interval_seconds,
            'running_lease_seconds': self._running_lease_seconds,
            'backpressure': self.supervisor_backpressure(),
            'last_started_at': self._supervisor_last_started_at,
            'last_run_at': self._supervisor_last_run_at,
            'last_error': self._supervisor_last_error,
            'last_decisions': list(self._supervisor_last_decisions),
            'last_triage': self._supervisor_last_triage,
            'last_autonomous_actions': list(self._supervisor_last_autonomous_actions),
        }

    async def enqueue_submit(self, payload: dict[str, Any], *, parent_task_id: str = '') -> dict[str, Any]:
        self._require_configured()
        queue = self._ensure_worker()
        task_id = uuid4().hex
        assert self._submitter is not None
        assert self._progress_reader is not None
        task = CgsQueuedTask(
            task_id=task_id,
            payload=dict(payload),
            submitter=self._submitter,
            progress_reader=self._progress_reader,
            parent_task_id=parent_task_id,
        )
        task.add_event(
            'queued',
            status=task.status,
            message='已加入 RV Agent 后台队列',
            parent_task_id=parent_task_id,
        )
        self._tasks[task_id] = task
        self._save_task(task)
        self._queued_task_ids.add(task_id)
        await queue.put(task_id)
        return {
            'submitted': True,
            'success': True,
            'queued': True,
            'task_id': task_id,
            'status': task.status,
            'message': '已加入 RV Agent 后台队列',
            'job': {
                'job_id': task_id,
                'task_id': task_id,
                'status': task.status,
                'stage': 'queued',
                'message': '已加入 RV Agent 后台队列',
                'parent_task_id': parent_task_id,
            },
        }

    def record_needs_user_job(
        self,
        *,
        payload: dict[str, Any],
        reason: str,
        phase: str,
        message: str,
        dlq: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        task_id = uuid4().hex
        task = CgsQueuedTask(
            task_id=task_id,
            payload=dict(payload),
            submitter=self._submitter or _unconfigured_submitter,
            progress_reader=self._progress_reader or _unconfigured_progress_reader,
            status='needs_user',
            error={
                'class': 'CgsJobNeedsUser',
                'message': message,
                'code': reason,
            },
            reaper_decision={
                'action': 'escalate_to_user',
                'reason': reason,
                'retryable': False,
            },
            dlq={
                'action': 'await_user_or_agent_mapping',
                'reason': reason,
                'payload': dict(payload),
                **(dlq or {}),
            },
        )
        task.final_event = self._final_payload(task, success=False, summary=message)
        task.add_event(phase, status=task.status, message=message, dlq=task.dlq)
        self._tasks[task_id] = task
        self._save_task(task)
        return task.snapshot()

    async def redrive_needs_user(
        self,
        task_id: str,
        payload: dict[str, Any],
        *,
        reason: str = 'manual_redrive',
    ) -> dict[str, Any] | None:
        parent = self._tasks.get(task_id)
        if parent is None:
            return None
        if parent.status != 'needs_user':
            return {
                'accepted': False,
                'code': 'redrive_not_allowed',
                'message': 'Only needs_user CGS jobs can be redriven',
                'parent': parent.snapshot(),
            }
        result = await self.enqueue_submit(payload, parent_task_id=task_id)
        child_task_id = str(result['task_id'])
        if parent.dlq is None:
            parent.dlq = {}
        child_ids = parent.dlq.get('redrive_child_task_ids')
        if not isinstance(child_ids, list):
            child_ids = []
        child_ids.append(child_task_id)
        parent.dlq['redrive_child_task_ids'] = child_ids
        parent.add_event(
            'redrive_submitted',
            status=parent.status,
            child_task_id=child_task_id,
            reason=reason,
            payload=dict(payload),
        )
        self._save_task(parent)
        return {
            'accepted': True,
            'queued': True,
            'parent_task_id': task_id,
            'task_id': child_task_id,
            'child': self.snapshot(child_task_id),
            'parent': parent.snapshot(),
            'job': result.get('job') or result,
        }

    async def redrive_many_needs_user(
        self,
        task_id: str,
        payloads: list[dict[str, Any]],
        *,
        reason: str = 'manual_redrive_plan',
    ) -> dict[str, Any] | None:
        parent = self._tasks.get(task_id)
        if parent is None:
            return None
        if parent.status != 'needs_user':
            return {
                'accepted': False,
                'code': 'redrive_not_allowed',
                'message': 'Only needs_user CGS jobs can be redriven',
                'parent': parent.snapshot(),
            }
        redrive_results: list[dict[str, Any]] = []
        child_task_ids: list[str] = []
        for payload in payloads:
            result = await self.redrive_needs_user(task_id, payload, reason=reason)
            if result is None:
                return None
            if result.get('accepted') is not True:
                return result
            child_task_id = str(result['task_id'])
            child_task_ids.append(child_task_id)
            redrive_results.append({
                'accepted': True,
                'task_id': child_task_id,
                'payload': dict(payload),
            })
        return {
            'accepted': True,
            'queued': True,
            'parent_task_id': task_id,
            'redrive_count': len(redrive_results),
            'accepted_count': len(redrive_results),
            'child_task_ids': child_task_ids,
            'redrive_results': redrive_results,
            'parent': self.snapshot(task_id),
        }

    async def redrive_repair_plan(
        self,
        task_id: str,
        *,
        reason: str = 'approved_repair_plan_redrive',
        approved_by: str = 'rv_agent',
        approve_model_proposal: bool = False,
    ) -> dict[str, Any] | None:
        parent = self._tasks.get(task_id)
        if parent is None:
            return None
        if parent.status != 'needs_user':
            return {
                'accepted': False,
                'code': 'redrive_not_allowed',
                'message': 'Only needs_user CGS jobs can be redriven',
                'parent': parent.snapshot(),
            }
        dlq = parent.dlq or {}
        if isinstance(dlq.get('redrive_child_task_ids'), list) and dlq['redrive_child_task_ids']:
            return {
                'accepted': False,
                'code': 'repair_plan_already_redriven',
                'message': 'repair_plan already has redrive child tasks',
                'parent': parent.snapshot(),
            }
        plan = dlq.get('repair_plan')
        if not isinstance(plan, dict) or plan.get('success') is not True:
            return {
                'accepted': False,
                'code': 'missing_repair_plan',
                'message': 'needs_user task does not have a successful repair_plan',
                'parent': parent.snapshot(),
            }
        mapping_source = str(plan.get('mapping_source') or '').strip()
        if mapping_source != 'deterministic_parent_titles' and not approve_model_proposal:
            return {
                'accepted': False,
                'code': 'repair_plan_requires_model_proposal_approval',
                'message': 'non-deterministic repair_plan redrive requires approve_model_proposal=true',
                'parent': parent.snapshot(),
            }
        payload = plan.get('redrive_payload')
        validation_error = self._validate_exact_repair_redrive_payload(payload)
        if validation_error is not None:
            return {
                'accepted': False,
                'code': validation_error['code'],
                'message': validation_error['message'],
                'parent': parent.snapshot(),
            }
        if parent.dlq is None:
            parent.dlq = {}
        approval = {
            'approved_at': _utc_now(),
            'approved_by': str(approved_by or 'rv_agent'),
            'reason': reason,
            'mapping_source': mapping_source,
        }
        parent.dlq['repair_plan_approval'] = approval
        parent.add_event('repair_plan_approved', status=parent.status, approval=approval, payload=dict(payload))
        self._save_task(parent)
        result = await self.redrive_needs_user(task_id, dict(payload), reason=reason)
        if result is None:
            return None
        if result.get('accepted') is not True:
            parent = self._tasks.get(task_id)
            if parent is not None:
                error = {
                    'code': str(result.get('code') or 'redrive_not_allowed'),
                    'message': str(result.get('message') or 'approved repair-plan redrive was rejected'),
                }
                if parent.dlq is None:
                    parent.dlq = {}
                parent.dlq['repair_plan_approval_error'] = error
                parent.add_event('repair_plan_approved_redrive_failed', status=parent.status, error=error)
                self._save_task(parent)
            return result
        result['repair_plan'] = dict(plan)
        result['approval'] = approval
        return result

    async def record_submit_summary(self, task_id: str, submit_summary: dict[str, Any]) -> None:
        task = self._tasks.get(task_id)
        if task is None:
            return
        task.submit_summary = dict(submit_summary)
        task.add_event('submit_summary_recorded', status=task.status)
        self._save_task(task)

    async def cancel(
        self,
        task_id: str,
        *,
        reason: str = 'user_stop',
        message: str = '',
        remember: bool = True,
    ) -> dict[str, Any] | None:
        task = self._tasks.get(task_id)
        if task is None:
            return None
        if task.status in _TERMINAL_STATUSES:
            return task.snapshot()
        normalized_reason = reason.strip() or 'user_stop'
        normalized_message = message.strip()
        task.status = 'cancelled'
        task.dlq = {
            'action': 'cancelled_by_user',
            'reason': normalized_reason,
            'message': normalized_message,
            'remember': remember,
            'payload': dict(task.payload),
        }
        summary = f"任务已取消：{normalized_message}" if normalized_message else '任务已取消'
        task.add_event(
            'cancelled',
            status=task.status,
            message=summary,
            reason=normalized_reason,
            cancel_message=normalized_message,
            remember=remember,
            dlq=task.dlq,
        )
        task.final_event = self._final_payload(task, success=False, summary=summary)
        self._save_task(task)
        return task.snapshot()

    async def reap_failed_tasks(self) -> list[dict[str, Any]]:
        decisions: list[dict[str, Any]] = []
        for task in sorted(self._tasks.values(), key=lambda item: item.updated_at):
            if task.status != 'failed':
                continue
            decision = self._reaper_decision(task)
            task.reaper_decision = decision
            if decision['action'] == 'retry_same_payload':
                task.retry_count += 1
                task.status = 'queued_waiting_cgs'
                task.next_retry_at = None
                task.add_event(
                    'reaper_retry_scheduled',
                    status=task.status,
                    decision=decision,
                    retry_count=task.retry_count,
                    max_retries=task.max_retries,
                )
                self._save_task(task)
                self._queued_task_ids.discard(task.task_id)
                self._enqueue_task(task.task_id)
            else:
                task.status = 'needs_user'
                task.dlq = {
                    'action': decision['action'],
                    'reason': decision['reason'],
                    'retry_count': task.retry_count,
                    'max_retries': task.max_retries,
                    'error': task.error,
                    'monitor_result': task.monitor_result,
                    'payload': dict(task.payload),
                }
                summary = f"任务需要人工处理：{decision['reason']}"
                task.final_event = self._final_payload(task, success=False, summary=summary)
                task.add_event('needs_user', status=task.status, decision=decision, dlq=task.dlq)
                self._save_task(task)
            decisions.append({'task_id': task.task_id, **decision, 'status': task.status})
        decisions.extend(await self.plan_needs_user_repairs())
        decisions.extend(await self.auto_redrive_repair_plans())
        return decisions

    def recover_stale_running_tasks(self) -> list[dict[str, Any]]:
        decisions: list[dict[str, Any]] = []
        now = datetime.now(timezone.utc)
        for task in sorted(self._tasks.values(), key=lambda item: item.updated_at):
            if task.status != 'running':
                continue
            if task.task_id in self._active_task_ids or task.task_id in self._queued_task_ids:
                continue
            age_seconds = self._task_age_seconds(task, now)
            if age_seconds is None or age_seconds <= self._running_lease_seconds:
                continue
            task.status = 'queued_waiting_cgs'
            task.add_event(
                'running_lease_expired_requeued',
                status=task.status,
                message='后台任务运行租约已过期，已重新加入队列',
                age_seconds=round(age_seconds, 3),
                running_lease_seconds=self._running_lease_seconds,
            )
            self._save_task(task)
            self._enqueue_task(task.task_id)
            decisions.append({
                'task_id': task.task_id,
                'action': 'running_lease_expired_requeued',
                'reason': 'running_lease_expired',
                'status': task.status,
                'age_seconds': round(age_seconds, 3),
                'running_lease_seconds': self._running_lease_seconds,
            })
        return decisions

    async def plan_needs_user_repairs(self) -> list[dict[str, Any]]:
        if self._repair_planner is None:
            return []
        decisions: list[dict[str, Any]] = []
        for task in sorted(self._tasks.values(), key=lambda item: item.updated_at):
            if not self._should_request_repair_plan(task):
                continue
            task.dlq = dict(task.dlq or {})
            attempts = int(task.dlq.get('repair_plan_attempts') or 0) + 1
            task.dlq['repair_plan_attempts'] = attempts
            task.add_event('repair_plan_requested', status=task.status, attempt=attempts, dlq=task.dlq)
            self._save_task(task)
            try:
                plan = await self._repair_planner(task.snapshot())
            except Exception as exc:
                error = {
                    'class': type(exc).__name__,
                    'message': str(exc),
                }
                task.dlq['repair_plan_error'] = error
                task.add_event('repair_plan_failed', status=task.status, error=error)
                self._save_task(task)
                decisions.append({
                    'task_id': task.task_id,
                    'action': 'repair_plan_failed',
                    'reason': 'repair_planner_exception',
                    'status': task.status,
                    'attempt': attempts,
                })
                continue
            if not isinstance(plan, dict) or not plan:
                task.dlq['repair_plan_error'] = {
                    'code': 'repair_planner_no_plan',
                    'message': 'repair planner did not return a plan',
                }
                task.add_event('repair_plan_failed', status=task.status, error=task.dlq['repair_plan_error'])
                self._save_task(task)
                decisions.append({
                    'task_id': task.task_id,
                    'action': 'repair_plan_failed',
                    'reason': 'repair_planner_no_plan',
                    'status': task.status,
                    'attempt': attempts,
                })
                continue
            if plan.get('isError'):
                task.dlq['repair_plan_error'] = dict(plan)
                task.add_event('repair_plan_failed', status=task.status, result=plan)
                self._save_task(task)
                decisions.append({
                    'task_id': task.task_id,
                    'action': 'repair_plan_failed',
                    'reason': str(plan.get('code') or 'repair_plan_error'),
                    'status': task.status,
                    'attempt': attempts,
                })
                continue
            if plan.get('success') is not True or not isinstance(plan.get('redrive_payload'), dict):
                task.dlq['repair_plan_error'] = {
                    'code': 'invalid_repair_plan',
                    'message': 'repair planner must return success=true with redrive_payload',
                    'plan': dict(plan),
                }
                task.add_event('repair_plan_failed', status=task.status, error=task.dlq['repair_plan_error'])
                self._save_task(task)
                decisions.append({
                    'task_id': task.task_id,
                    'action': 'repair_plan_failed',
                    'reason': 'invalid_repair_plan',
                    'status': task.status,
                    'attempt': attempts,
                })
                continue
            task.dlq['repair_plan'] = dict(plan)
            task.add_event('repair_plan_ready', status=task.status, plan=plan)
            self._save_task(task)
            decisions.append({
                'task_id': task.task_id,
                'action': 'repair_plan_ready',
                'reason': str(plan.get('reason') or 'repair_plan_ready'),
                'status': task.status,
                'attempt': attempts,
            })
        return decisions

    async def auto_redrive_repair_plans(self) -> list[dict[str, Any]]:
        if not self._auto_redrive_repair_plans:
            return []
        backpressure = self.supervisor_backpressure()
        decisions: list[dict[str, Any]] = []
        deferred_task_ids: list[str] = []
        for task in sorted(self._tasks.values(), key=lambda item: item.updated_at):
            decision = self._auto_redrive_decision(task)
            if decision is None:
                continue
            if decision['action'] == 'auto_redrive_blocked':
                if task.dlq is None:
                    task.dlq = {}
                task.dlq['auto_redrive_blocked'] = {
                    'code': decision['reason'],
                    'message': decision['message'],
                }
                task.add_event('repair_plan_auto_redrive_blocked', status=task.status, decision=decision)
                self._save_task(task)
                decisions.append({
                    'task_id': task.task_id,
                    'action': 'repair_plan_auto_redrive_blocked',
                    'reason': decision['reason'],
                    'status': task.status,
                })
                continue
            payload = decision['payload']
            if backpressure is not None:
                deferred_task_ids.append(task.task_id)
                continue
            task.add_event('repair_plan_auto_redrive_requested', status=task.status, payload=dict(payload))
            self._save_task(task)
            result = await self.redrive_needs_user(
                task.task_id,
                payload,
                reason='auto_repair_plan_redrive',
            )
            if result is None:
                error = {
                    'code': 'missing_task',
                    'message': 'parent task disappeared before automatic repair-plan redrive',
                }
                if task.dlq is None:
                    task.dlq = {}
                task.dlq['auto_redrive_error'] = error
                task.add_event('repair_plan_auto_redrive_failed', status=task.status, error=error)
                self._save_task(task)
                decisions.append({
                    'task_id': task.task_id,
                    'action': 'repair_plan_auto_redrive_failed',
                    'reason': 'missing_task',
                    'status': task.status,
                })
                continue
            if result.get('accepted') is not True:
                error = {
                    'code': str(result.get('code') or 'redrive_not_allowed'),
                    'message': str(result.get('message') or 'automatic repair-plan redrive was rejected'),
                }
                parent = self._tasks.get(task.task_id)
                if parent is not None:
                    if parent.dlq is None:
                        parent.dlq = {}
                    parent.dlq['auto_redrive_error'] = error
                    parent.add_event('repair_plan_auto_redrive_failed', status=parent.status, error=error)
                    self._save_task(parent)
                decisions.append({
                    'task_id': task.task_id,
                    'action': 'repair_plan_auto_redrive_failed',
                    'reason': error['code'],
                    'status': task.status,
                })
                continue
            decisions.append({
                'task_id': task.task_id,
                'action': 'repair_plan_auto_redriven',
                'reason': 'auto_repair_plan_redrive',
                'status': task.status,
                'child_task_id': result['task_id'],
            })
        if deferred_task_ids and backpressure is not None:
            decisions.append({
                'action': 'repair_plan_auto_redrive_deferred',
                'reason': 'cgs_queue_backpressure',
                'status': 'deferred',
                'task_count': len(deferred_task_ids),
                'task_ids': deferred_task_ids[:10],
                'backpressure': backpressure,
            })
        return decisions

    def snapshot(self, task_id: str) -> dict[str, Any] | None:
        task = self._tasks.get(task_id)
        return task.snapshot() if task is not None else None

    def events(self, task_id: str, *, after: int = 0) -> list[dict[str, Any]] | None:
        task = self._tasks.get(task_id)
        if task is None:
            return None
        return [event for event in task.events if int(event.get('seq') or 0) > after]

    def list_snapshots(self) -> list[dict[str, Any]]:
        return [task.snapshot() for task in sorted(self._tasks.values(), key=lambda item: item.created_at, reverse=True)]

    def queue_status(
        self,
        *,
        statuses: set[str] | None = None,
        limit: int = 10,
    ) -> dict[str, Any]:
        allowed_statuses = {'queued_waiting_cgs', 'running', 'completed', 'failed', 'cancelled', 'needs_user'}
        selected_statuses = statuses or {'queued_waiting_cgs', 'running', 'failed', 'needs_user'}
        selected_statuses = {status for status in selected_statuses if status in allowed_statuses}
        status_counts = {status: 0 for status in sorted(allowed_statuses)}
        snapshots = self.list_snapshots()
        for snapshot in snapshots:
            status = str(snapshot.get('status') or '')
            if status in status_counts:
                status_counts[status] += 1
        filtered = [
            snapshot for snapshot in snapshots
            if str(snapshot.get('status') or '') in selected_statuses
        ][:limit]
        active_count = status_counts['queued_waiting_cgs'] + status_counts['running']
        attention_count = status_counts['failed'] + status_counts['needs_user']
        return {
            'success': True,
            'total_count': len(snapshots),
            'active_count': active_count,
            'attention_count': attention_count,
            'status_counts': status_counts,
            'statuses': sorted(selected_statuses),
            'limit': limit,
            'tasks': [self._queue_status_task(snapshot) for snapshot in filtered],
            'supervisor': self.supervisor_snapshot(),
        }

    async def supervisor_triage(self, *, limit: int = 5) -> dict[str, Any]:
        maintenance_decisions = self.recover_stale_running_tasks()
        maintenance_decisions.extend(await self.reap_failed_tasks())
        triage = self._build_supervisor_triage(maintenance_decisions=maintenance_decisions, limit=limit)
        self._supervisor_last_triage = self._supervisor_triage_snapshot(triage)
        return {
            **triage,
            'supervisor': self.supervisor_snapshot(),
        }

    def _build_supervisor_triage(
        self,
        *,
        maintenance_decisions: list[dict[str, Any]],
        limit: int,
    ) -> dict[str, Any]:
        queue_status = self.queue_status(
            statuses={'queued_waiting_cgs', 'running', 'failed', 'needs_user'},
            limit=50,
        )
        snapshots = [
            snapshot for snapshot in self.list_snapshots()
            if str(snapshot.get('status') or '') in {'queued_waiting_cgs', 'running', 'failed', 'needs_user'}
        ]
        recommendations = sorted(
            (
                self._triage_recommendation(snapshot)
                for snapshot in snapshots
            ),
            key=lambda item: (int(item['priority']), str(item['updated_at'] or '')),
        )[:limit]
        triage_status = 'idle'
        if queue_status['attention_count']:
            triage_status = 'attention_required'
        elif queue_status['active_count']:
            triage_status = 'active'
        return {
            'success': True,
            'status': triage_status,
            'recommended_count': len(recommendations),
            'recommendations': recommendations,
            'maintenance_decisions': maintenance_decisions,
            'queue': queue_status,
        }

    def _supervisor_triage_snapshot(self, triage: dict[str, Any]) -> dict[str, Any]:
        queue = triage.get('queue') if isinstance(triage.get('queue'), dict) else {}
        return {
            'status': triage.get('status'),
            'generated_at': _utc_now(),
            'recommended_count': triage.get('recommended_count') or 0,
            'maintenance_decision_count': len(triage.get('maintenance_decisions') or []),
            'active_count': queue.get('active_count') or 0,
            'attention_count': queue.get('attention_count') or 0,
            'recommendations': list(triage.get('recommendations') or []),
        }

    def has_active_work(self) -> bool:
        return any(task.status not in _TERMINAL_STATUSES for task in self._tasks.values())

    def supervisor_backpressure(self) -> dict[str, Any] | None:
        pressure = self._latest_queue_full_pressure()
        if pressure is None:
            return None
        timestamp = self._parse_event_timestamp(str(pressure.get('timestamp') or ''))
        if timestamp is None:
            return None
        now = datetime.now(timezone.utc)
        elapsed_seconds = max(0.0, (now - timestamp).total_seconds())
        cooldown_seconds = self._supervisor_backpressure_cooldown_seconds(pressure)
        if elapsed_seconds > cooldown_seconds:
            return None
        until = timestamp + timedelta(seconds=cooldown_seconds)
        return {
            'active': True,
            'code': 'queue_full',
            'reason': 'cgs_queue_backpressure',
            'task_id': pressure.get('task_id') or '',
            'event_seq': pressure.get('event_seq') or 0,
            'timestamp': pressure.get('timestamp') or '',
            'elapsed_seconds': round(elapsed_seconds, 3),
            'cooldown_seconds': cooldown_seconds,
            'until': until.isoformat(timespec='milliseconds'),
            'submit_pressure': pressure,
        }

    def find_payload_fingerprint(
        self,
        *,
        source: str,
        fingerprint: str,
        statuses: set[CgsTaskStatus] | None = None,
    ) -> dict[str, Any] | None:
        for task in sorted(self._tasks.values(), key=lambda item: item.created_at, reverse=True):
            if statuses is not None and task.status not in statuses:
                continue
            if task.payload.get('source') != source:
                continue
            if str(task.payload.get('fingerprint') or '') == fingerprint:
                return task.snapshot()
        return None

    def _require_configured(self) -> None:
        if self._submitter is None or self._progress_reader is None:
            raise RuntimeError('CGS job queue is not configured')

    def _ensure_worker(self) -> asyncio.Queue[str]:
        loop = asyncio.get_running_loop()
        if self._queue is None or self._loop is not loop:
            self._queue = asyncio.Queue()
            self._loop = loop
            self._worker = None
        if self._worker is None or self._worker.done():
            self._worker = loop.create_task(self._run(), name='rv-cgs-job-queue')
        return self._queue

    def _enqueue_pending_tasks(self) -> None:
        for task in self._tasks.values():
            if task.status not in _TERMINAL_STATUSES:
                self._enqueue_task(task.task_id)

    def _enqueue_task(self, task_id: str) -> None:
        queue = self._ensure_worker()
        if task_id in self._queued_task_ids:
            return
        self._queued_task_ids.add(task_id)
        queue.put_nowait(task_id)

    async def _run(self) -> None:
        assert self._queue is not None
        while True:
            task_id = await self._queue.get()
            try:
                task = self._tasks.get(task_id)
                if task is not None and task.status != 'cancelled':
                    await self._run_task(task)
            except Exception as exc:
                self._logger.exception(f'CGS queued task failed: {task_id}: {exc}')
                task = self._tasks.get(task_id)
                if task is not None:
                    self._mark_failed(task, exc)
            finally:
                self._queued_task_ids.discard(task_id)
                self._queue.task_done()

    async def _run_supervisor(self) -> None:
        while True:
            try:
                decisions = self.recover_stale_running_tasks()
                decisions.extend(await self.reap_failed_tasks())
                backpressure = self.supervisor_backpressure()
                if self._idle_maintenance is not None and not self.has_active_work():
                    if backpressure is None:
                        decisions.extend(await self._idle_maintenance())
                    else:
                        decisions.append({
                            'action': 'idle_maintenance_deferred',
                            'reason': 'cgs_queue_backpressure',
                            'status': 'deferred',
                            'backpressure': backpressure,
                        })
                triage = self._build_supervisor_triage(maintenance_decisions=decisions, limit=5)
                autonomous_actions = self._supervisor_autonomous_decision_actions(decisions)
                autonomous_actions.extend(self._run_supervisor_autonomous_actions(triage))
                if autonomous_actions:
                    self._supervisor_last_autonomous_actions = autonomous_actions
                    triage = self._build_supervisor_triage(maintenance_decisions=decisions, limit=5)
                self._supervisor_last_triage = self._supervisor_triage_snapshot(triage)
                self._supervisor_last_decisions = decisions
                self._supervisor_last_run_at = _utc_now()
                self._supervisor_last_error = None
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                self._supervisor_last_run_at = _utc_now()
                self._supervisor_last_error = {
                    'class': type(exc).__name__,
                    'message': str(exc),
                }
                self._logger.exception(f'CGS job supervisor failed: {exc}')
            await asyncio.sleep(self._supervisor_interval_seconds)

    async def _run_task(self, task: CgsQueuedTask) -> None:
        self._active_task_ids.add(task.task_id)
        try:
            try:
                task.status = 'running'
                task.add_event('submitting', status=task.status)
                self._save_task(task)
                submit_result = await task.submitter(dict(task.payload))
            except Exception as exc:
                retry_code = self._cgs_submit_retry_code(exc)
                if retry_code:
                    task.status = 'queued_waiting_cgs'
                    phase = 'cgs_queue_backpressure' if retry_code == 'queue_full' else 'queued_waiting_cgs'
                    pressure_detail = self._cgs_submit_retry_detail(exc)
                    task.add_event(
                        phase,
                        status=task.status,
                        code=retry_code,
                        message=str(exc),
                        retry_after_seconds=_CGS_BUSY_RETRY_SECONDS,
                        **pressure_detail,
                    )
                    self._save_task(task)
                    await asyncio.sleep(_CGS_BUSY_RETRY_SECONDS)
                    if task.status != 'cancelled':
                        self._queued_task_ids.discard(task.task_id)
                        self._enqueue_task(task.task_id)
                    return
                self._mark_failed(task, exc)
                return

            task.submit_result = submit_result
            job = submit_result.get('job') if isinstance(submit_result.get('job'), dict) else submit_result
            if isinstance(job, dict):
                task.cgs_job_id = str(job.get('job_id') or job.get('id') or '')
            task.add_event('submitted_to_cgs', status=task.status, cgs_job_id=task.cgs_job_id)
            self._save_task(task)
            await self._monitor(task)
        finally:
            self._active_task_ids.discard(task.task_id)

    async def _monitor(self, task: CgsQueuedTask) -> None:
        monitor = CgsProgressMonitor(
            client=None,
            tool_names=set(),
            progress_reader=task.progress_reader,
            poll_limit=_MONITOR_POLL_LIMIT,
        )
        async for item in monitor.iter(task.submit_summary or task.submit_result or task.payload):
            if isinstance(item, CgsMonitorProgressItem):
                task.progress = item.progress
                task.add_event('progress', status=task.status, progress=item.progress)
                self._save_task(task)
                continue
            if isinstance(item, CgsMonitorCompletionItem):
                payload = item.payload()
                task.monitor_result = payload
                terminal_status = str(payload.get('terminalStatus') or '').strip().lower()
                task.status = 'completed' if terminal_status == 'completed' else 'failed'
                task.final_event = self._final_payload(
                    task,
                    success=task.status == 'completed',
                    summary=str(payload.get('summary') or ('下载完成' if task.status == 'completed' else '下载状态未确认')),
                )
                task.add_event('completed', status=task.status, monitor_result=payload)
                self._save_task(task)

    def _mark_failed(self, task: CgsQueuedTask, exc: BaseException) -> None:
        task.status = 'failed'
        task.error = {
            'class': type(exc).__name__,
            'message': str(exc),
            'code': str(getattr(exc, 'code', '') or ''),
        }
        task.final_event = self._final_payload(task, success=False, summary=str(exc) or 'CGS 后台任务失败')
        task.add_event('failed', status=task.status, error=task.error)
        self._save_task(task)

    def _cgs_submit_retry_code(self, exc: BaseException) -> str:
        code = str(getattr(exc, 'code', '') or '').strip()
        return code if code in {'job_running', 'queue_full'} else ''

    def _cgs_submit_retry_detail(self, exc: BaseException) -> dict[str, Any]:
        detail: dict[str, Any] = {}
        status_code = getattr(exc, 'status_code', None)
        if isinstance(status_code, int):
            detail['http_status_code'] = status_code
        raw_detail = getattr(exc, 'detail', None)
        if callable(raw_detail):
            raw_detail = raw_detail()
        if not isinstance(raw_detail, dict):
            raw_detail = {}
        for key in ('queued_count', 'queue_capacity', 'queue_available', 'queue_position'):
            value = raw_detail.get(key, getattr(exc, key, None))
            if isinstance(value, (int, float)):
                detail[key] = value
        retry_after_seconds = raw_detail.get('retry_after_seconds', getattr(exc, 'retry_after_seconds', None))
        if isinstance(retry_after_seconds, (int, float)):
            detail['upstream_retry_after_seconds'] = retry_after_seconds
        return detail

    def _latest_queue_full_pressure(self) -> dict[str, Any] | None:
        latest: tuple[datetime, dict[str, Any]] | None = None
        for task in self._tasks.values():
            pressure = task.submit_pressure()
            if not isinstance(pressure, dict) or pressure.get('code') != 'queue_full':
                continue
            timestamp = self._parse_event_timestamp(str(pressure.get('timestamp') or ''))
            if timestamp is None:
                continue
            candidate = {**pressure, 'task_id': task.task_id}
            if latest is None or timestamp > latest[0]:
                latest = (timestamp, candidate)
        return latest[1] if latest is not None else None

    def _supervisor_backpressure_cooldown_seconds(self, pressure: dict[str, Any]) -> float:
        values = [self._supervisor_backpressure_base_cooldown_seconds]
        for key in ('upstream_retry_after_seconds', 'retry_after_seconds'):
            value = pressure.get(key)
            if isinstance(value, (int, float)) and value > 0:
                values.append(float(value))
        return max(values)

    def _parse_event_timestamp(self, value: str) -> datetime | None:
        if not value:
            return None
        try:
            timestamp = datetime.fromisoformat(value)
        except ValueError:
            return None
        if timestamp.tzinfo is None:
            return timestamp.replace(tzinfo=timezone.utc)
        return timestamp.astimezone(timezone.utc)

    def _task_age_seconds(self, task: CgsQueuedTask, now: datetime) -> float | None:
        try:
            updated_at = datetime.fromisoformat(task.updated_at)
        except ValueError:
            return None
        if updated_at.tzinfo is None:
            updated_at = updated_at.replace(tzinfo=timezone.utc)
        return max(0.0, (now - updated_at).total_seconds())

    def _queue_status_task(self, snapshot: dict[str, Any]) -> dict[str, Any]:
        payload = snapshot.get('payload') if isinstance(snapshot.get('payload'), dict) else {}
        trigger = payload.get('trigger') if isinstance(payload.get('trigger'), dict) else {}
        error = snapshot.get('error') if isinstance(snapshot.get('error'), dict) else {}
        recovery_hint = snapshot.get('recovery_hint') if isinstance(snapshot.get('recovery_hint'), dict) else {}
        item = {
            'task_id': snapshot.get('task_id'),
            'status': snapshot.get('status'),
            'created_at': snapshot.get('created_at'),
            'updated_at': snapshot.get('updated_at'),
            'parent_task_id': snapshot.get('parent_task_id') or '',
            'source': payload.get('source') or trigger.get('source'),
            'book': payload.get('book') or trigger.get('book'),
            'ep': payload.get('ep') or trigger.get('ep'),
            'error_code': error.get('code') or '',
            'event_count': snapshot.get('event_count') or 0,
            'recovery_hint': recovery_hint,
        }
        submit_pressure = snapshot.get('submit_pressure')
        if isinstance(submit_pressure, dict):
            item['submit_pressure'] = submit_pressure
        return item

    def _run_supervisor_autonomous_actions(self, triage: dict[str, Any]) -> list[dict[str, Any]]:
        actions: list[dict[str, Any]] = []
        recommendations = triage.get('recommendations')
        if not isinstance(recommendations, list):
            return actions
        for recommendation in recommendations:
            if not isinstance(recommendation, dict):
                continue
            action = self._record_supervisor_inspection(recommendation)
            if action is not None:
                actions.append(action)
        return actions

    def _supervisor_autonomous_decision_actions(self, decisions: list[dict[str, Any]]) -> list[dict[str, Any]]:
        actions: list[dict[str, Any]] = []
        for decision in decisions:
            action = str(decision.get('action') or '')
            if action not in {
                'repair_plan_ready',
                'repair_plan_auto_redriven',
                'repair_plan_auto_redrive_blocked',
                'repair_plan_auto_redrive_failed',
            }:
                continue
            item = {
                'task_id': decision.get('task_id'),
                'action': action,
                'status': decision.get('status'),
                'reason': decision.get('reason') or '',
                'source': 'resident_supervisor',
            }
            if decision.get('child_task_id'):
                item['child_task_id'] = decision['child_task_id']
            if decision.get('attempt'):
                item['attempt'] = decision['attempt']
            actions.append(item)
        return actions

    def _record_supervisor_inspection(self, recommendation: dict[str, Any]) -> dict[str, Any] | None:
        if not self._supervisor_should_inspect(recommendation):
            return None
        task_id = str(recommendation.get('task_id') or '')
        task = self._tasks.get(task_id)
        if task is None:
            return None
        fingerprint = self._supervisor_inspection_fingerprint(task, recommendation)
        dlq = dict(task.dlq or {})
        autonomy = dict(dlq.get('supervisor_autonomy') or {})
        if autonomy.get('last_inspection_fingerprint') == fingerprint:
            return None
        inspected_at = _utc_now()
        diagnosis = self._supervisor_diagnosis_packet(task, recommendation)
        autonomy.update({
            'last_inspection_fingerprint': fingerprint,
            'last_inspected_at': inspected_at,
            'last_recommendation': self._supervisor_inspection_payload(recommendation),
            'last_diagnosis': diagnosis,
        })
        dlq['supervisor_autonomy'] = autonomy
        task.dlq = dlq
        task.add_event(
            'supervisor_inspected_task',
            status=task.status,
            inspected_at=inspected_at,
            recommendation=autonomy['last_recommendation'],
            diagnosis=diagnosis,
        )
        self._save_task(task)
        return {
            'task_id': task.task_id,
            'action': 'supervisor_inspected_task',
            'status': task.status,
            'reason': str(recommendation.get('reason') or ''),
            'next_tool': 'cgs_inspect_task',
            'follow_up_tool': str(recommendation.get('follow_up_tool') or ''),
            'inspected_at': inspected_at,
            'diagnosis': diagnosis,
        }

    def _supervisor_should_inspect(self, recommendation: dict[str, Any]) -> bool:
        status = str(recommendation.get('status') or '')
        if status not in {'failed', 'needs_user'}:
            return False
        if recommendation.get('next_tool') != 'cgs_inspect_task':
            return False
        return bool(recommendation.get('requires_agent') or recommendation.get('follow_up_tool'))

    def _supervisor_inspection_fingerprint(
        self,
        task: CgsQueuedTask,
        recommendation: dict[str, Any],
    ) -> str:
        parts = [
            str(recommendation.get('status') or ''),
            str(recommendation.get('action') or ''),
            str(recommendation.get('reason') or ''),
            str(recommendation.get('follow_up_tool') or ''),
            str(bool(recommendation.get('requires_user_confirmation'))),
            str(recommendation.get('source') or ''),
            str(recommendation.get('book') or ''),
            str(recommendation.get('ep') or ''),
        ]
        source_events = self._supervisor_diagnosis_source_events(task)
        parts.append(str(len(source_events)))
        parts.append(str(source_events[-1].get('timestamp') if source_events else task.updated_at))
        return '|'.join(parts)

    def _supervisor_diagnosis_source_events(self, task: CgsQueuedTask) -> list[dict[str, Any]]:
        return [
            event for event in task.events
            if event.get('phase') != 'supervisor_inspected_task'
        ]

    def _supervisor_diagnosis_packet(
        self,
        task: CgsQueuedTask,
        recommendation: dict[str, Any],
    ) -> dict[str, Any]:
        source_events = self._supervisor_diagnosis_source_events(task)
        recent_events = source_events[-5:]
        error = dict(task.error or {})
        dlq = dict(task.dlq or {})
        recovery_hint = task.recovery_hint()
        diagnosis: dict[str, Any] = {
            'task_id': task.task_id,
            'status': task.status,
            'updated_at': task.updated_at,
            'event_count': len(source_events),
            'latest_event_seq': int(source_events[-1].get('seq') or 0) if source_events else 0,
            'recent_event_phases': [str(event.get('phase') or '') for event in recent_events],
            'recovery_hint': recovery_hint,
            'recommendation': self._supervisor_inspection_payload(recommendation),
        }
        if task.parent_task_id:
            diagnosis['parent_task_id'] = task.parent_task_id
        if error:
            diagnosis['error'] = {
                'class': error.get('class') or '',
                'code': error.get('code') or '',
                'message': error.get('message') or '',
            }
        if dlq:
            diagnosis['dlq'] = {
                'action': dlq.get('action') or '',
                'reason': dlq.get('reason') or '',
                'retry_count': dlq.get('retry_count'),
                'max_retries': dlq.get('max_retries'),
            }
        return diagnosis

    def _supervisor_inspection_payload(self, recommendation: dict[str, Any]) -> dict[str, Any]:
        payload: dict[str, Any] = {
            'status': recommendation.get('status'),
            'action': recommendation.get('action'),
            'reason': recommendation.get('reason') or '',
            'summary': recommendation.get('summary') or '',
            'next_step': recommendation.get('next_step') or '',
            'next_tool': recommendation.get('next_tool') or '',
            'next_arguments': recommendation.get('next_arguments') or {},
            'follow_up_tool': recommendation.get('follow_up_tool') or '',
            'requires_user_confirmation': bool(recommendation.get('requires_user_confirmation')),
        }
        for key in ('source', 'book', 'ep', 'parent_task_id'):
            if recommendation.get(key):
                payload[key] = recommendation[key]
        return payload

    def _triage_recommendation(self, snapshot: dict[str, Any]) -> dict[str, Any]:
        task = self._queue_status_task(snapshot)
        hint = task['recovery_hint'] if isinstance(task.get('recovery_hint'), dict) else {}
        status = str(task.get('status') or '')
        action = str(hint.get('action') or 'inspect_task')
        follow_up_tool = self._triage_follow_up_tool(action, status)
        priority = self._triage_priority(status, action)
        next_tool = self._triage_next_tool(status)
        recommendation = {
            'task_id': task['task_id'],
            'status': status,
            'priority': priority,
            'action': self._triage_action(action, status),
            'reason': hint.get('reason') or task.get('error_code') or status,
            'summary': hint.get('summary') or '',
            'next_step': hint.get('next_step') or '',
            'next_tool': next_tool,
            'next_arguments': {'task_id': task['task_id']},
            'follow_up_tool': follow_up_tool,
            'requires_agent': bool(hint.get('requires_agent')),
            'requires_user_confirmation': bool(hint.get('repair_plan_ready') and follow_up_tool == 'cgs_redrive_repair_plan'),
            'source': task.get('source') or '',
            'book': task.get('book') or '',
            'ep': task.get('ep') or '',
            'updated_at': task.get('updated_at'),
        }
        if task.get('parent_task_id'):
            recommendation['parent_task_id'] = task['parent_task_id']
        return recommendation

    def _triage_next_tool(self, status: str) -> str:
        if status in {'queued_waiting_cgs', 'running'}:
            return 'cgs_watch_task'
        return 'cgs_inspect_task'

    def _triage_follow_up_tool(self, action: str, status: str) -> str:
        if status == 'needs_user':
            if action == 'redrive_planned':
                return 'cgs_redrive_repair_plan'
            if action == 'plan_reader_redrive':
                return 'cgs_plan_reader_redrive'
            if action == 'plan_library_doctor_redrive':
                return 'cgs_plan_library_doctor_redrive'
            if action == 'plan_cross_site_repair':
                return 'cgs_plan_cross_site_repair'
            if action == 'plan_repair_redrive':
                return 'cgs_plan_repair_redrive'
        if status == 'failed':
            return 'cgs_inspect_task'
        return ''

    def _triage_action(self, action: str, status: str) -> str:
        if status == 'queued_waiting_cgs':
            return 'watch_queue'
        if status == 'running':
            return 'watch_progress'
        if status == 'failed':
            return 'inspect_failure'
        if action == 'redrive_planned':
            return 'review_repair_plan'
        return action or 'inspect_task'

    def _triage_priority(self, status: str, action: str) -> int:
        if status == 'needs_user' and action == 'redrive_planned':
            return 10
        if status == 'needs_user':
            return 20
        if status == 'failed':
            return 30
        if status == 'running':
            return 70
        if status == 'queued_waiting_cgs':
            return 80
        return 90

    def _reaper_decision(self, task: CgsQueuedTask) -> dict[str, Any]:
        if task.retry_count >= task.max_retries:
            return {
                'action': self._repair_escalation_action(task),
                'reason': 'retry_budget_exhausted',
                'retryable': False,
            }
        if not self._is_retryable_failure(task):
            return {
                'action': self._repair_escalation_action(task),
                'reason': 'permanent_failure_code',
                'retryable': False,
            }
        return {
            'action': 'retry_same_payload',
            'reason': 'transient_or_unknown_failure',
            'retryable': True,
        }

    def _is_retryable_failure(self, task: CgsQueuedTask) -> bool:
        code = str((task.error or {}).get('code') or '').strip()
        if code in _PERMANENT_FAILURE_CODES:
            return False
        terminal_status = str((task.monitor_result or {}).get('terminalStatus') or '').strip().lower()
        if terminal_status in {'invalid_payload', 'invalid_episode_key', 'chapters_required'}:
            return False
        return True

    def _repair_escalation_action(self, task: CgsQueuedTask) -> str:
        if self._payload_episode_key_count(task.payload) > 1:
            return 'retry_split'
        if task.payload.get('book_keys') or task.payload.get('episode_selections'):
            return 'retry_other_site'
        return 'escalate_to_user'

    def _should_request_repair_plan(self, task: CgsQueuedTask) -> bool:
        if task.status != 'needs_user':
            return False
        dlq = task.dlq or {}
        if dlq.get('action') != 'retry_other_site':
            return False
        if isinstance(dlq.get('repair_plan'), dict) or isinstance(dlq.get('repair_plan_error'), dict):
            return False
        if isinstance(dlq.get('redrive_child_task_ids'), list) and dlq['redrive_child_task_ids']:
            return False
        return True

    def _auto_redrive_decision(self, task: CgsQueuedTask) -> dict[str, Any] | None:
        if task.status != 'needs_user':
            return None
        dlq = task.dlq or {}
        if dlq.get('action') != 'retry_other_site':
            return None
        if isinstance(dlq.get('redrive_child_task_ids'), list) and dlq['redrive_child_task_ids']:
            return None
        if isinstance(dlq.get('auto_redrive_error'), dict) or isinstance(dlq.get('auto_redrive_blocked'), dict):
            return None
        plan = dlq.get('repair_plan')
        if not isinstance(plan, dict):
            return None
        if plan.get('success') is not True:
            return self._auto_redrive_block('invalid_repair_plan', 'repair_plan must have success=true')
        if plan.get('mapping_source') != 'deterministic_parent_titles':
            return self._auto_redrive_block(
                'non_deterministic_repair_plan',
                'automatic redrive requires deterministic_parent_titles mapping_source',
            )
        payload = plan.get('redrive_payload')
        validation_error = self._validate_exact_repair_redrive_payload(payload)
        if validation_error is not None:
            return self._auto_redrive_block(validation_error['code'], validation_error['message'])
        return {'action': 'auto_redrive', 'payload': dict(payload)}

    def _auto_redrive_block(self, code: str, message: str) -> dict[str, Any]:
        return {'action': 'auto_redrive_blocked', 'reason': code, 'message': message}

    def _validate_exact_repair_redrive_payload(self, value: Any) -> dict[str, str] | None:
        if not isinstance(value, dict):
            return {'code': 'invalid_redrive_payload', 'message': 'redrive_payload must be an object'}
        session_id = str(value.get('session_id') or '').strip()
        if not session_id:
            return {'code': 'invalid_redrive_payload', 'message': 'redrive_payload.session_id is required'}
        if value.get('book_keys') not in (None, []):
            return {
                'code': 'whole_book_auto_redrive_forbidden',
                'message': 'repair-plan redrive requires exact episode_selections, not book_keys',
            }
        selections = value.get('episode_selections')
        if not isinstance(selections, list) or not selections:
            return {
                'code': 'missing_episode_selections',
                'message': 'repair-plan redrive requires non-empty episode_selections',
            }
        episode_count = 0
        for selection in selections:
            if not isinstance(selection, dict):
                return {'code': 'invalid_episode_selection', 'message': 'episode_selections items must be objects'}
            if not str(selection.get('book_key') or '').strip():
                return {'code': 'invalid_episode_selection', 'message': 'episode selection book_key is required'}
            episode_keys = selection.get('episode_keys')
            if not isinstance(episode_keys, list) or not episode_keys:
                return {'code': 'invalid_episode_selection', 'message': 'episode selection episode_keys are required'}
            for key in episode_keys:
                if not str(key or '').strip():
                    return {'code': 'invalid_episode_selection', 'message': 'episode_keys must not contain blank values'}
            episode_count += len(episode_keys)
        if episode_count > 20:
            return {'code': 'too_many_repair_episodes', 'message': 'repair-plan redrive is limited to 20 episodes'}
        return None

    def _payload_episode_key_count(self, payload: dict[str, Any]) -> int:
        selections = payload.get('episode_selections')
        if not isinstance(selections, list):
            return 0
        count = 0
        for item in selections:
            if not isinstance(item, dict):
                continue
            episode_keys = item.get('episode_keys')
            if isinstance(episode_keys, list):
                count += len([key for key in episode_keys if str(key or '').strip()])
        return count

    def _final_payload(self, task: CgsQueuedTask, *, success: bool, summary: str) -> dict[str, Any]:
        status = 'completed' if success else 'failed'
        final_summary = {
            'schema_version': 1,
            'status': status,
            'title': '下载完成' if success else '下载失败',
            'headline': '',
            'summary': summary,
            'blocks': [],
            'finished_badges': (task.monitor_result or {}).get('finishedBadges') or [],
            'warnings': [] if success else [summary],
        }
        return {
            'success': success,
            'summary': summary,
            'final_summary': final_summary,
            'schema_version': 1,
            'monitor_result': task.monitor_result,
            'task_id': task.task_id,
            'reaper_decision': task.reaper_decision,
        }

    def _save_task(self, task: CgsQueuedTask) -> None:
        if self._store is None:
            return
        self._store.save_task(task.snapshot(), list(task.events))

    def _load_store_tasks(self) -> None:
        assert self._store is not None
        for snapshot, events in self._store.load_tasks():
            task_id = str(snapshot.get('task_id') or '')
            if not task_id or task_id in self._tasks:
                continue
            task = self._task_from_snapshot(snapshot, events)
            self._tasks[task_id] = task
            if task.status not in _TERMINAL_STATUSES:
                task.status = 'queued_waiting_cgs'
                task.add_event('restored_after_restart', status=task.status, message='任务已从持久化队列恢复')
                self._save_task(task)

    def _task_from_snapshot(self, snapshot: dict[str, Any], events: list[dict[str, Any]]) -> CgsQueuedTask:
        status = str(snapshot.get('status') or 'queued_waiting_cgs')
        if status not in {'queued_waiting_cgs', 'running', 'completed', 'failed', 'cancelled', 'needs_user'}:
            status = 'queued_waiting_cgs'
        payload = snapshot.get('payload') if isinstance(snapshot.get('payload'), dict) else {}
        task = CgsQueuedTask(
            task_id=str(snapshot['task_id']),
            payload=dict(payload),
            submitter=self._submitter or _unconfigured_submitter,
            progress_reader=self._progress_reader or _unconfigured_progress_reader,
            status=status,  # type: ignore[arg-type]
            created_at=str(snapshot.get('created_at') or _utc_now()),
            updated_at=str(snapshot.get('updated_at') or _utc_now()),
            cgs_job_id=str(snapshot.get('cgs_job_id') or ''),
            submit_result=snapshot.get('submit_result') if isinstance(snapshot.get('submit_result'), dict) else None,
            submit_summary=snapshot.get('submit_summary') if isinstance(snapshot.get('submit_summary'), dict) else None,
            progress=snapshot.get('progress') if isinstance(snapshot.get('progress'), dict) else None,
            monitor_result=snapshot.get('monitor_result') if isinstance(snapshot.get('monitor_result'), dict) else None,
            final_event=snapshot.get('final_event') if isinstance(snapshot.get('final_event'), dict) else None,
            error=snapshot.get('error') if isinstance(snapshot.get('error'), dict) else None,
            retry_count=int(snapshot.get('retry_count') or 0),
            max_retries=int(snapshot.get('max_retries') or _DEFAULT_REAPER_MAX_RETRIES),
            next_retry_at=str(snapshot.get('next_retry_at') or '') or None,
            reaper_decision=snapshot.get('reaper_decision') if isinstance(snapshot.get('reaper_decision'), dict) else None,
            parent_task_id=str(snapshot.get('parent_task_id') or ''),
            dlq=snapshot.get('dlq') if isinstance(snapshot.get('dlq'), dict) else None,
            events=list(events),
        )
        return task


cgs_job_queue = CgsJobQueue()
_active_cgs_job_queue: ContextVar[CgsJobQueue | None] = ContextVar('active_cgs_job_queue', default=None)


def activate_cgs_job_queue(queue: CgsJobQueue) -> Token[CgsJobQueue | None]:
    return _active_cgs_job_queue.set(queue)


def reset_active_cgs_job_queue(token: Token[CgsJobQueue | None]) -> None:
    _active_cgs_job_queue.reset(token)


def active_cgs_job_queue() -> CgsJobQueue | None:
    return _active_cgs_job_queue.get()
