"""Cross-site candidate planning for CGS repair workflows."""

from __future__ import annotations

import re
from typing import Any

_MIN_SELECT_SCORE = 90
_MIN_PROPOSAL_CONFIDENCE = 0.85


def plan_cross_site_repair(
    *,
    parent_task_id: str,
    parent_snapshot: dict[str, Any],
    candidates: Any,
    expected_title: Any = None,
    exclude_book_keys: Any = None,
    max_candidates: Any = None,
) -> dict[str, Any]:
    if parent_snapshot.get('status') != 'needs_user':
        return {
            'isError': True,
            'code': 'redrive_not_allowed',
            'message': 'Only needs_user CGS repair tasks can be planned for cross-site repair',
            'parent': parent_snapshot,
        }
    action = str(((parent_snapshot.get('dlq') or {}).get('action')) or '').strip()
    if action not in {'retry_other_site', 'retry_split'}:
        return {
            'isError': True,
            'code': 'not_repair_task',
            'message': 'Parent task is not marked for retry_other_site or retry_split repair',
            'parent_task_id': parent_task_id,
            'parent': parent_snapshot,
        }
    title = _expected_title(parent_snapshot, expected_title)
    if not title:
        return {
            'isError': True,
            'code': 'missing_expected_title',
            'message': 'expected_title is required when the parent task has no book/title metadata',
            'parent_task_id': parent_task_id,
        }
    candidate_rows = _candidate_rows(candidates)
    if isinstance(candidate_rows, dict) and candidate_rows.get('isError'):
        return candidate_rows
    excluded_keys = _excluded_book_keys(parent_snapshot, exclude_book_keys)
    filtered = [
        candidate for candidate in candidate_rows
        if candidate['book_key'] not in excluded_keys
    ]
    if not filtered:
        return {
            'isError': True,
            'code': 'no_cross_site_candidates',
            'message': 'No candidate books remain after excluding the original failed book keys',
            'parent_task_id': parent_task_id,
            'expected_title': title,
            'excluded_book_keys': sorted(excluded_keys),
        }
    limit_result = _max_candidates(max_candidates)
    if isinstance(limit_result, dict):
        return limit_result
    plans = sorted(
        [_score_candidate(candidate, title) for candidate in filtered],
        key=lambda item: (-int(item['score']), int(item['position'])),
    )[:limit_result]
    best = plans[0]
    tied_best = [item for item in plans if item['score'] == best['score']]
    selected = best if best['score'] >= _MIN_SELECT_SCORE and len(tied_best) == 1 else None
    result: dict[str, Any] = {
        'success': selected is not None,
        'parent_task_id': parent_task_id,
        'action': action,
        'expected_title': title,
        'excluded_book_keys': sorted(excluded_keys),
        'candidate_plans': plans,
        'requires_user_confirmation': selected is None,
    }
    if selected is None:
        result.update({
            'code': 'cross_site_candidate_ambiguous' if len(tied_best) > 1 else 'cross_site_candidate_low_confidence',
            'message': 'No unique high-confidence cross-site candidate was found',
        })
        return result
    result.update({
        'selected_candidate': selected,
        'next_tool': 'cgs_list_book_episodes',
        'next_arguments': {'book_key': selected['book_key']},
        'reason': 'cross_site_candidate_mapped',
    })
    return result


def plan_cross_site_episode_mapping(
    *,
    parent_task_id: str,
    parent_snapshot: dict[str, Any],
    session_id: str,
    book_key: str,
    episodes: Any,
    mapping_proposal: Any = None,
) -> dict[str, Any]:
    if parent_snapshot.get('status') != 'needs_user':
        return {
            'isError': True,
            'code': 'redrive_not_allowed',
            'message': 'Only needs_user CGS repair tasks can be planned for cross-site episode mapping',
            'parent': parent_snapshot,
        }
    action = str(((parent_snapshot.get('dlq') or {}).get('action')) or '').strip()
    if action != 'retry_other_site':
        return {
            'isError': True,
            'code': 'not_retry_other_site_task',
            'message': 'Cross-site episode mapping is only valid for retry_other_site repair tasks',
            'parent_task_id': parent_task_id,
            'parent': parent_snapshot,
        }
    normalized_book_key = book_key.strip()
    if not normalized_book_key:
        return {'isError': True, 'code': 'invalid_payload', 'message': 'book_key is required'}
    if not session_id.strip():
        return {'isError': True, 'code': 'invalid_payload', 'message': 'session_id is required'}
    episode_rows = _episode_rows(episodes)
    if isinstance(episode_rows, dict) and episode_rows.get('isError'):
        return episode_rows
    targets = _parent_episode_targets(parent_snapshot)
    if isinstance(targets, dict) and targets.get('isError'):
        return targets
    if mapping_proposal is None:
        mapping_result = _deterministic_episode_mapping(targets, episode_rows)
        mapping_source = 'deterministic_parent_titles'
    else:
        mapping_result = _validated_episode_mapping_proposal(targets, episode_rows, mapping_proposal)
        mapping_source = 'validated_mapping_proposal'
    if isinstance(mapping_result, dict) and mapping_result.get('isError'):
        return mapping_result

    episode_keys = [item['target_episode_key'] for item in mapping_result]
    selected_by_key = {episode['episode_key']: episode for episode in episode_rows}
    selected_episodes = [selected_by_key[key] for key in episode_keys]
    episode_selections = [{'book_key': normalized_book_key, 'episode_keys': episode_keys}]
    return {
        'success': True,
        'parent_task_id': parent_task_id,
        'session_id': session_id,
        'action': 'retry_other_site',
        'book_key': normalized_book_key,
        'mapping_source': mapping_source,
        'episode_mappings': mapping_result,
        'selected_episodes': selected_episodes,
        'episode_selections': episode_selections,
        'redrive_payload': {
            'session_id': session_id,
            'book_keys': [],
            'episode_selections': episode_selections,
        },
        'reason': 'cross_site_episode_mapping_planned',
    }


def _expected_title(parent_snapshot: dict[str, Any], override: Any = None) -> str:
    override_title = str(override or '').strip()
    if override_title:
        return override_title
    for source in (
        parent_snapshot.get('payload'),
        (parent_snapshot.get('dlq') or {}).get('payload'),
    ):
        if not isinstance(source, dict):
            continue
        for key in ('book', 'title', 'name'):
            title = str(source.get(key) or '').strip()
            if title:
                return title
    submit_summary = parent_snapshot.get('submit_summary')
    arguments = submit_summary.get('arguments') if isinstance(submit_summary, dict) else None
    book_titles = arguments.get('book_titles') if isinstance(arguments, dict) else None
    if isinstance(book_titles, list):
        for title in book_titles:
            clean_title = str(title or '').strip()
            if clean_title:
                return clean_title
    return ''


def _candidate_rows(value: Any) -> list[dict[str, Any]] | dict[str, Any]:
    raw_candidates = value.get('books') if isinstance(value, dict) else value
    if not isinstance(raw_candidates, list):
        return {'isError': True, 'code': 'invalid_payload', 'message': 'candidates must be a list or object with books'}
    rows: list[dict[str, Any]] = []
    for position, item in enumerate(raw_candidates):
        if not isinstance(item, dict):
            return {'isError': True, 'code': 'invalid_payload', 'message': 'candidate items must be objects'}
        book_key = str(item.get('book_key') or item.get('key') or '').strip()
        title = str(item.get('name') or item.get('title') or item.get('book') or '').strip()
        if not book_key or not title:
            continue
        rows.append({
            'book_key': book_key,
            'title': title,
            'site': item.get('site') or item.get('site_name') or item.get('spider_name'),
            'source': item.get('source'),
            'artist': item.get('artist') or item.get('author'),
            'position': position,
        })
    if not rows:
        return {'isError': True, 'code': 'no_cross_site_candidates', 'message': 'candidates contain no usable book_key/title rows'}
    return rows


def _excluded_book_keys(parent_snapshot: dict[str, Any], extra: Any = None) -> set[str]:
    excluded = set(_string_list(extra))
    for source in (
        parent_snapshot.get('payload'),
        (parent_snapshot.get('dlq') or {}).get('payload'),
    ):
        if not isinstance(source, dict):
            continue
        excluded.update(_string_list(source.get('book_keys')))
        selections = source.get('episode_selections')
        if isinstance(selections, list):
            for selection in selections:
                if isinstance(selection, dict):
                    book_key = str(selection.get('book_key') or '').strip()
                    if book_key:
                        excluded.add(book_key)
    return excluded


def _score_candidate(candidate: dict[str, Any], expected_title: str) -> dict[str, Any]:
    normalized_expected = _normalize_title(expected_title)
    normalized_title = _normalize_title(candidate['title'])
    score = 0
    match_reason = 'low_similarity'
    if normalized_title == normalized_expected:
        score = 100
        match_reason = 'exact_title'
    elif normalized_expected and (
        normalized_expected in normalized_title
        or normalized_title in normalized_expected
    ):
        score = 92
        match_reason = 'contained_title'
    elif _token_overlap(normalized_expected, normalized_title) >= 0.8:
        score = 84
        match_reason = 'token_overlap'
    elif _token_overlap(normalized_expected, normalized_title) >= 0.5:
        score = 65
        match_reason = 'partial_token_overlap'
    return {
        **candidate,
        'score': score,
        'confidence': 'high' if score >= 90 else 'medium' if score >= 70 else 'low',
        'match_reason': match_reason,
    }


def _normalize_title(value: str) -> str:
    return re.sub(r'[\W_]+', '', value, flags=re.UNICODE).casefold()


def _token_overlap(left: str, right: str) -> float:
    left_tokens = set(re.findall(r'[\w]+', left, flags=re.UNICODE))
    right_tokens = set(re.findall(r'[\w]+', right, flags=re.UNICODE))
    if not left_tokens or not right_tokens:
        return 0.0
    return len(left_tokens & right_tokens) / max(len(left_tokens), len(right_tokens))


def _string_list(value: Any) -> list[str]:
    if not isinstance(value, list):
        return []
    return [str(item).strip() for item in value if str(item or '').strip()]


def _max_candidates(value: Any) -> int | dict[str, Any]:
    if value is None:
        return 5
    try:
        limit = int(value)
    except (TypeError, ValueError):
        return {'isError': True, 'code': 'invalid_payload', 'message': 'max_candidates must be an integer'}
    if limit < 1 or limit > 10:
        return {'isError': True, 'code': 'invalid_payload', 'message': 'max_candidates must be between 1 and 10'}
    return limit


def _episode_rows(value: Any) -> list[dict[str, Any]] | dict[str, Any]:
    if not isinstance(value, list):
        return {'isError': True, 'code': 'invalid_payload', 'message': 'episodes must be a list'}
    episodes: list[dict[str, Any]] = []
    for position, item in enumerate(value):
        if not isinstance(item, dict):
            return {'isError': True, 'code': 'invalid_payload', 'message': 'episodes items must be objects'}
        episode_key = str(item.get('episode_key') or '').strip()
        name = str(item.get('name') or '').strip()
        if not episode_key or 'idx' not in item or not name:
            return {
                'isError': True,
                'code': 'invalid_payload',
                'message': 'episodes items must include episode_key, idx, and name',
            }
        episodes.append({
            'episode_key': episode_key,
            'idx': item.get('idx'),
            'name': name,
            'position': position,
        })
    if not episodes:
        return {'isError': True, 'code': 'invalid_payload', 'message': 'episodes must not be empty'}
    if len({episode['episode_key'] for episode in episodes}) != len(episodes):
        return {'isError': True, 'code': 'duplicate_episode_keys', 'message': 'episodes episode_key values must be unique'}
    return episodes


def _parent_episode_targets(parent_snapshot: dict[str, Any]) -> list[dict[str, Any]] | dict[str, Any]:
    targets: list[dict[str, Any]] = []
    seen: set[tuple[str, str]] = set()
    for selection in _parent_submit_summary_selections(parent_snapshot):
        keys = _string_list(selection.get('episode_keys'))
        titles = _string_list(selection.get('episode_titles'))
        width = max(len(keys), len(titles))
        for index in range(width):
            target = {
                'source_episode_key': keys[index] if index < len(keys) else '',
                'source_episode_title': titles[index] if index < len(titles) else '',
            }
            _append_episode_target(targets, seen, target)
    for selection in _parent_payload_selections(parent_snapshot):
        for key in _string_list(selection.get('episode_keys')):
            _append_episode_target(targets, seen, {'source_episode_key': key, 'source_episode_title': ''})
    if not targets:
        return {
            'isError': True,
            'code': 'missing_parent_episode_targets',
            'message': 'Parent task has no episode_keys or episode_titles to map across sites',
        }
    if len(targets) > 20:
        return {
            'isError': True,
            'code': 'too_many_repair_episodes',
            'message': 'Parent episode targets must include at most 20 items',
        }
    return targets


def _append_episode_target(
    targets: list[dict[str, Any]],
    seen: set[tuple[str, str]],
    target: dict[str, str],
) -> None:
    key = str(target.get('source_episode_key') or '').strip()
    title = str(target.get('source_episode_title') or '').strip()
    if not key and not title:
        return
    if key and any(existing.get('source_episode_key') == key for existing in targets):
        return
    identity = (key, _normalize_episode_title(title))
    if identity in seen:
        return
    seen.add(identity)
    targets.append({
        'source_episode_key': key,
        'source_episode_title': title,
        'source_episode_number': _episode_number(title or key),
        'normalized_title': _normalize_episode_title(title),
    })


def _parent_submit_summary_selections(parent_snapshot: dict[str, Any]) -> list[dict[str, Any]]:
    submit_summary = parent_snapshot.get('submit_summary')
    arguments = submit_summary.get('arguments') if isinstance(submit_summary, dict) else None
    selections = arguments.get('episode_selections') if isinstance(arguments, dict) else None
    return [selection for selection in selections if isinstance(selection, dict)] if isinstance(selections, list) else []


def _parent_payload_selections(parent_snapshot: dict[str, Any]) -> list[dict[str, Any]]:
    selections: list[dict[str, Any]] = []
    for source in (
        parent_snapshot.get('payload'),
        (parent_snapshot.get('dlq') or {}).get('payload'),
    ):
        if not isinstance(source, dict):
            continue
        raw_selections = source.get('episode_selections')
        if isinstance(raw_selections, list):
            selections.extend(selection for selection in raw_selections if isinstance(selection, dict))
    return selections


def _deterministic_episode_mapping(
    targets: list[dict[str, Any]],
    episodes: list[dict[str, Any]],
) -> list[dict[str, Any]] | dict[str, Any]:
    if any(not target.get('source_episode_title') for target in targets):
        return {
            'isError': True,
            'code': 'missing_parent_episode_titles',
            'message': 'mapping_proposal is required because deterministic cross-site mapping needs parent episode_titles',
            'targets': _public_targets(targets),
        }
    by_normalized_name: dict[str, list[dict[str, Any]]] = {}
    by_number: dict[int, list[dict[str, Any]]] = {}
    for episode in episodes:
        by_normalized_name.setdefault(_normalize_episode_title(episode['name']), []).append(episode)
        number = _episode_number(episode.get('idx'))
        if number is not None:
            by_number.setdefault(number, []).append(episode)
    mapped: list[dict[str, Any]] = []
    missing: list[dict[str, Any]] = []
    ambiguous: list[dict[str, Any]] = []
    for target in targets:
        matches = by_normalized_name.get(target['normalized_title'], [])
        if not matches and target.get('source_episode_number') is not None:
            matches = by_number.get(target['source_episode_number'], [])
        if not matches:
            missing.append(_public_target(target))
            continue
        if len(matches) > 1:
            ambiguous.append({
                **_public_target(target),
                'matches': [_episode_candidate(match) for match in matches],
            })
            continue
        mapped.append(_episode_mapping_row(target, matches[0], confidence=1.0, match_reason='deterministic_title_or_number'))
    return _finalize_episode_mappings(mapped, missing=missing, ambiguous=ambiguous, episodes=episodes)


def _validated_episode_mapping_proposal(
    targets: list[dict[str, Any]],
    episodes: list[dict[str, Any]],
    value: Any,
) -> list[dict[str, Any]] | dict[str, Any]:
    rows_result = _proposal_rows(value)
    if isinstance(rows_result, dict) and rows_result.get('isError'):
        return rows_result
    by_episode_key = {episode['episode_key']: episode for episode in episodes}
    targets_by_key = {
        target['source_episode_key']: target
        for target in targets
        if target.get('source_episode_key')
    }
    targets_by_title: dict[str, list[dict[str, Any]]] = {}
    for target in targets:
        if target.get('normalized_title'):
            targets_by_title.setdefault(target['normalized_title'], []).append(target)
    mapped_by_identity: dict[tuple[str, str], dict[str, Any]] = {}
    missing: list[dict[str, Any]] = []
    ambiguous: list[dict[str, Any]] = []
    invalid_rows: list[dict[str, Any]] = []
    used_target_keys: set[str] = set()
    for index, row in enumerate(rows_result):
        target = _proposal_target(row, targets_by_key, targets_by_title)
        if isinstance(target, dict) and target.get('isError'):
            invalid_rows.append({'index': index, **target})
            continue
        target_episode_key = row['target_episode_key']
        target_episode = by_episode_key.get(target_episode_key)
        if target_episode is None:
            invalid_rows.append({
                'index': index,
                'code': 'cross_site_episode_key_missing',
                'target_episode_key': target_episode_key,
            })
            continue
        confidence = row['confidence']
        if confidence < _MIN_PROPOSAL_CONFIDENCE:
            invalid_rows.append({
                'index': index,
                'code': 'cross_site_episode_mapping_low_confidence',
                'confidence': confidence,
                'minimum_confidence': _MIN_PROPOSAL_CONFIDENCE,
            })
            continue
        if target_episode_key in used_target_keys:
            invalid_rows.append({
                'index': index,
                'code': 'duplicate_target_episode_key',
                'target_episode_key': target_episode_key,
            })
            continue
        identity = _target_identity(target)
        if identity in mapped_by_identity:
            invalid_rows.append({'index': index, 'code': 'duplicate_source_episode'})
            continue
        mapped_by_identity[identity] = _episode_mapping_row(
            target,
            target_episode,
            confidence=confidence,
            match_reason=row.get('reason') or 'model_proposal_validated',
        )
        used_target_keys.add(target_episode_key)
    mapped: list[dict[str, Any]] = []
    for target in targets:
        row = mapped_by_identity.get(_target_identity(target))
        if row is None:
            missing.append(_public_target(target))
        else:
            mapped.append(row)
    if invalid_rows:
        return {
            'isError': True,
            'code': 'invalid_cross_site_episode_mapping_proposal',
            'message': 'mapping_proposal must map known parent targets to existing unique target episode_keys with sufficient confidence',
            'invalid_rows': invalid_rows,
            'targets': _public_targets(targets),
            'candidates': [_episode_candidate(item) for item in episodes[:12]],
        }
    return _finalize_episode_mappings(mapped, missing=missing, ambiguous=ambiguous, episodes=episodes)


def _proposal_rows(value: Any) -> list[dict[str, Any]] | dict[str, Any]:
    raw_rows = value.get('mappings') if isinstance(value, dict) else value
    if not isinstance(raw_rows, list):
        return {'isError': True, 'code': 'invalid_payload', 'message': 'mapping_proposal must be a list or object with mappings'}
    if not raw_rows:
        return {'isError': True, 'code': 'invalid_payload', 'message': 'mapping_proposal must not be empty'}
    if len(raw_rows) > 20:
        return {'isError': True, 'code': 'too_many_repair_episodes', 'message': 'mapping_proposal must include at most 20 items'}
    rows: list[dict[str, Any]] = []
    for index, item in enumerate(raw_rows):
        if not isinstance(item, dict):
            return {'isError': True, 'code': 'invalid_payload', 'message': 'mapping_proposal items must be objects', 'index': index}
        target_episode_key = str(item.get('target_episode_key') or item.get('episode_key') or '').strip()
        if not target_episode_key:
            return {'isError': True, 'code': 'invalid_payload', 'message': 'mapping_proposal items must include target_episode_key', 'index': index}
        try:
            confidence = float(item.get('confidence'))
        except (TypeError, ValueError):
            return {'isError': True, 'code': 'invalid_payload', 'message': 'mapping_proposal confidence must be a number', 'index': index}
        rows.append({
            'source_episode_key': str(item.get('source_episode_key') or '').strip(),
            'source_episode_title': str(item.get('source_episode_title') or '').strip(),
            'target_episode_key': target_episode_key,
            'confidence': confidence,
            'reason': str(item.get('reason') or '').strip(),
        })
    return rows


def _proposal_target(
    row: dict[str, Any],
    targets_by_key: dict[str, dict[str, Any]],
    targets_by_title: dict[str, list[dict[str, Any]]],
) -> dict[str, Any]:
    source_key = row.get('source_episode_key')
    if source_key:
        target = targets_by_key.get(source_key)
        if target is None:
            return {'isError': True, 'code': 'unknown_source_episode_key', 'source_episode_key': source_key}
        return target
    normalized_title = _normalize_episode_title(row.get('source_episode_title') or '')
    if normalized_title:
        matches = targets_by_title.get(normalized_title, [])
        if len(matches) == 1:
            return matches[0]
        if len(matches) > 1:
            return {'isError': True, 'code': 'ambiguous_source_episode_title', 'source_episode_title': row.get('source_episode_title')}
    return {'isError': True, 'code': 'missing_source_episode_identity'}


def _finalize_episode_mappings(
    mapped: list[dict[str, Any]],
    *,
    missing: list[dict[str, Any]],
    ambiguous: list[dict[str, Any]],
    episodes: list[dict[str, Any]],
) -> list[dict[str, Any]] | dict[str, Any]:
    if missing:
        return {
            'isError': True,
            'code': 'cross_site_episode_mapping_missing',
            'message': 'Parent episode targets could not be mapped to the selected alternate book episodes',
            'missing': missing,
            'candidates': [_episode_candidate(item) for item in episodes[:12]],
            'requires_user_confirmation': True,
        }
    if ambiguous:
        return {
            'isError': True,
            'code': 'cross_site_episode_mapping_ambiguous',
            'message': 'Parent episode targets map to multiple alternate book episodes',
            'ambiguous': ambiguous,
            'requires_user_confirmation': True,
        }
    target_keys = [item['target_episode_key'] for item in mapped]
    if len(set(target_keys)) != len(target_keys):
        return {
            'isError': True,
            'code': 'duplicate_target_episode_key',
            'message': 'Mapped target episode keys must be unique',
        }
    return mapped


def _episode_mapping_row(
    target: dict[str, Any],
    episode: dict[str, Any],
    *,
    confidence: float,
    match_reason: str,
) -> dict[str, Any]:
    return {
        **_public_target(target),
        'target_episode_key': episode['episode_key'],
        'target_episode_idx': episode['idx'],
        'target_episode_name': episode['name'],
        'confidence': round(confidence, 4),
        'match_reason': match_reason,
    }


def _public_targets(targets: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return [_public_target(target) for target in targets]


def _public_target(target: dict[str, Any]) -> dict[str, Any]:
    return {
        'source_episode_key': target.get('source_episode_key') or '',
        'source_episode_title': target.get('source_episode_title') or '',
        'source_episode_number': target.get('source_episode_number'),
    }


def _target_identity(target: dict[str, Any]) -> tuple[str, str]:
    return (str(target.get('source_episode_key') or ''), str(target.get('normalized_title') or ''))


def _normalize_episode_title(value: Any) -> str:
    return re.sub(r'[\W_]+', '', str(value or ''), flags=re.UNICODE).casefold()


def _episode_number(value: Any) -> int | None:
    if isinstance(value, int):
        return value
    text = str(value or '').strip()
    if not text:
        return None
    match = re.search(r'(\d+)', text)
    return int(match.group(1)) if match else None


def _episode_candidate(episode: dict[str, Any]) -> dict[str, Any]:
    return {
        'episode_key': episode['episode_key'],
        'idx': episode['idx'],
        'name': episode['name'],
    }
