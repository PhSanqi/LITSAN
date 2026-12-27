"""Small supervised relation-ranking experiment on synthetic graphs.

Uses the exact graph projection from the storage probe. No test identities or
labels are node features. This is a structural feasibility test, not QA accuracy.
"""
import argparse
import json
import random
from pathlib import Path
from datetime import date

import torch
from torch import nn
from litsan_relation_probe import graph_view, KINDS, RELATIONS, STATES, DEPTHS

QUERY_ROLES = ['subject', 'object', 'asserted_by']
FACET_VALUES = ['unknown', 'affirmed', 'negated', 'actual', 'planned', 'hypothetical']
QUERY_END = len(KINDS) + 1 + len(QUERY_ROLES)
FEATURES = QUERY_END + len(FACET_VALUES) + len(STATES) + len(DEPTHS) + 8


def encode_graph(g, needle, role):
    index = {n['id']: i for i, n in enumerate(g['nodes'])}
    x = torch.zeros(len(g['nodes']), FEATURES)
    candidates = []
    for i, n in enumerate(g['nodes']):
        x[i, KINDS.index(n['kind'])] = 1
        x[i, len(KINDS)] = float(n['label'] == needle and n['kind'] == 'entity')
        x[i, len(KINDS) + 1 + QUERY_ROLES.index(role)] = 1
        payload = n.get('payload', {})
        offset = QUERY_END
        for value, vocabulary in [(payload.get('value'), FACET_VALUES), (payload.get('development_state'), STATES), (payload.get('value'), DEPTHS)]:
            if value in vocabulary:
                x[i, offset + vocabulary.index(value)] = 1
            offset += len(vocabulary)
        score = payload.get('score')
        if n['kind'] == 'confidence_assessment' and score is not None:
            x[i, offset:offset + 2] = torch.tensor([score, 1])
        for j, field in enumerate(['start', 'end', 'at']):
            if n['kind'] == 'time_context' and payload.get(field):
                days = (date.fromisoformat(payload[field]) - date(2020, 1, 1)).days
                x[i, offset + 2 + 2*j:offset + 4 + 2*j] = torch.tensor([days / 3652.5, 1])
        if n['kind'] == 'claim':
            candidates.append(i)
    assert torch.isfinite(x).all()
    src = torch.tensor([index[e['source']] for e in g['edges']], dtype=torch.long)
    dst = torch.tensor([index[e['target']] for e in g['edges']], dtype=torch.long)
    rel = torch.tensor([RELATIONS.index(e['relation']) for e in g['edges']], dtype=torch.long)
    return x, src, dst, rel, torch.tensor(candidates, dtype=torch.long)


def example(seed):
    rng = random.Random(seed)
    role = QUERY_ROLES[seed % len(QUERY_ROLES)]
    scope = f'case-{seed}'
    needle = f'person-{seed}'
    claims = []
    assignments = QUERY_ROLES * 4
    rng.shuffle(assignments)
    for i, assigned in enumerate(assignments):
        c = dict(account='synthetic', project=scope, id=f'claim-{i}', revision=1,
                 subject=f'person-other-{seed}-{i}', object=f'object-{seed}-{i}',
                 asserted_by=f'reporter-{seed}-{i}', event=f'event-{seed}-{i}',
                 source=f'source-{seed}-{i}', domain='demo')
        c[assigned] = needle
        claims.append(c)
    g = graph_view(claims)
    rng.shuffle(g['nodes'])
    encoded = encode_graph(g, needle, role)
    labels = [float(g['nodes'][i]['claim'][role] == needle) for i in encoded[-1]]
    return (*encoded, torch.tensor(labels))


def batch(examples):
    xs, sources, targets, relations, candidates, labels = [], [], [], [], [], []
    offset = 0
    for x, src, dst, rel, cand, y in examples:
        xs.append(x); sources.append(src + offset); targets.append(dst + offset)
        relations.append(rel); candidates.append(cand + offset); labels.append(y)
        offset += len(x)
    return tuple(torch.cat(v) for v in [xs, sources, targets, relations, candidates, labels])


class Ranker(nn.Module):
    def __init__(self, mode):
        super().__init__()
        self.mode = mode
        self.local = nn.Linear(FEATURES, 16)
        self.messages = nn.ModuleList(nn.Linear(FEATURES, 16, bias=False) for _ in range(len(RELATIONS) if mode == 'typed' else 1))
        self.score = nn.Sequential(nn.ReLU(), nn.Linear(16, 1))

    def forward(self, example):
        x, src, dst, rel, candidates, _ = example
        h = self.local(x)
        if self.mode != 'no_graph':
            for r, layer in enumerate(self.messages):
                mask = rel == r if self.mode == 'typed' else torch.ones_like(rel, dtype=torch.bool)
                h.index_add_(0, dst[mask], layer(x[src[mask]]))
        return self.score(h[candidates]).squeeze(-1)


def evaluate(model, examples):
    correct, recall, total = 0, 0.0, 0
    with torch.no_grad():
        for e in examples:
            k = int(e[-1].sum())
            selected = model(e).topk(k).indices
            hits = int(e[-1][selected].sum())
            correct += hits == k
            recall += hits / k
            total += 1
    return {'exact_set': correct / total, 'recall_at_4': recall / total, 'graphs': total}


def check_facets():
    c = dict(account='probe', project='features', id='claim', revision=1,
             subject='C1', object='R1', asserted_by='test-runner', event='T1', source='test-log', domain='development',
             valid_from='2025-04-02', known_from='2025-04-03', polarity=False, modality='actual',
             development_state='failed', information_depth='validation', assessment={'score': 0.99})
    g = graph_view([c])
    x, *edges = encode_graph(g, 'C1', 'subject')
    checks = []
    for relation, field, replacement in [('validity_time', 'start', '2025-04-01'), ('recorded_time', 'at', '2025-04-02'), ('polarity', 'value', 'affirmed'), ('modality', 'value', 'planned'), ('modality', 'development_state', 'validated'), ('confidence', 'score', 0), ('information_depth', 'value', 'overview')]:
        i = next(i for i, n in enumerate(g['nodes']) if n['label'] == relation)
        changed = json.loads(json.dumps(g))
        changed['nodes'][i]['payload'][field] = replacement
        y, *_ = encode_graph(changed, 'C1', 'subject')
        assert not torch.equal(x[i], y[i]), (relation, field)
        checks.append(relation + ':' + field)
    i = next(i for i, n in enumerate(g['nodes']) if n['kind'] == 'confidence_assessment')
    g['nodes'][i]['payload']['score'] = 0
    zero, *_ = encode_graph(g, 'C1', 'subject')
    del g['nodes'][i]['payload']['score']
    unknown, *_ = encode_graph(g, 'C1', 'subject')
    assert not torch.equal(zero[i], unknown[i])
    checks.append('zero_confidence_differs_from_unassessed')
    return checks


def run(output):
    if output.exists():
        raise ValueError('choose a new result file')
    torch.set_num_threads(1)
    facet_checks = check_facets()
    train_ids, test_ids = list(range(120)), list(range(1000, 1060))
    assert not set(train_ids) & set(test_ids)
    training = batch([example(i) for i in train_ids])
    testing = [example(i) for i in test_ids]
    results = []
    for seed in [7, 19, 41]:
        for mode in ['no_graph', 'untyped', 'typed']:
            torch.manual_seed(seed)
            model = Ranker(mode)
            opt = torch.optim.Adam(model.parameters(), lr=0.02)
            for _ in range(160):
                opt.zero_grad()
                loss = nn.functional.binary_cross_entropy_with_logits(model(training), training[-1])
                loss.backward(); opt.step()
            results.append({'seed': seed, 'mode': mode, 'loss': float(loss.detach()), **evaluate(model, testing)})
    # An explicit role lookup is the stronger, non-neural baseline on these inputs.
    deterministic = []
    for e in testing:
        x, src, dst, rel, candidates, labels = e
        requested = int(x[0, len(KINDS) + 1:QUERY_END].argmax())
        matched = {int(d) for s, d, r in zip(src, dst, rel) if x[s, len(KINDS)] == 1 and r == RELATIONS.index(QUERY_ROLES[requested])}
        chosen = torch.tensor([float(int(c) in matched) for c in candidates])
        deterministic.append(bool(torch.equal(chosen, labels)))
    result = {'contract': 'litsan-gnn-role-probe-v2', 'torch': torch.__version__, 'node_kinds': KINDS, 'relations': RELATIONS, 'features': FEATURES, 'facet_encoding_checks': facet_checks, 'train_graphs': 120, 'test_graphs': 60,
              'claims_per_graph': 12, 'seeds': [7, 19, 41], 'results': results,
              'typed_lookup_exact_set': sum(deterministic) / len(deterministic),
              'limitation': 'Synthetic role selection; all claims are already admitted. No text extraction, temporal learning, multi-hop QA, unseen relation types or public-benchmark gain demonstrated.',
              'split': 'Disjoint graph/entity/source identifiers; same three role templates; no labels or IDs in features.'}
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(result, indent=2))
    print(json.dumps(result))


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--output', type=Path, required=True)
    run(parser.parse_args().output)
