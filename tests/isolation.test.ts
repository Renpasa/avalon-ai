import { describe, it, mock, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import type { GameConfig, Player, Role } from '../src/types/avalon';
import { ROLE_SIDE } from '../src/types/avalon';
import { assignRoles, calculateVisibility } from '../src/engine/setup';
import { createInitialGameState, proposeTeam } from '../src/engine/gameLoop';
import { batchPromptCallCount, resetBatchPromptCallCount } from '../src/engine/llm';
import { llmManager } from '../src/engine/LlmManager';
import { buildPlayerView, createInitialSeatMemories } from '../src/engine/agents/privateView';
import {
  PROVIDER_ADAPTERS,
  applyRound1HumanQuickReply,
  invokeSeatAdapter,
  mockCedarAdapter,
  mockEmberAdapter,
  runRound1TableTalkExchange,
  runVariantBProposal,
} from '../src/engine/agents/providers';
import {
  clearRuntimeConfigForTesting,
  setRuntimeConfigForTesting,
} from '../src/engine/agents/rng';

function makeExplicitPlayers(roles: Role[], prefix: string): Player[] {
  const players: Player[] = roles.map((role, idx) => ({
    id: idx,
    name: idx === 0 ? '你 (You)' : `AI-${idx}`,
    role,
    side: ROLE_SIDE[role],
    isAI: idx !== 0,
    visibleTo: [],
    visibleLabels: {},
    privateRoleNote: `ROLE_CANARY_${prefix}_SEAT_${idx}_${role}`,
  }));

  for (const p of players) {
    const vis = calculateVisibility(p, players);
    p.visibleTo = vis.canSee;
    p.visibleLabels = vis.labels;
  }

  return players;
}

describe('Synthetic Isolation & Variant B Prototype Tests', () => {
  beforeEach(() => {
    resetBatchPromptCallCount();
    setRuntimeConfigForTesting({ seed: 20261115, variant: 'B' });
  });

  afterEach(() => {
    clearRuntimeConfigForTesting();
  });

  it('5-player setup: enforces per-seat role canary and memory canary isolation across all 25 (viewer, owner) pairs', () => {
    const config: GameConfig = {
      playerCount: 5,
      specialRoles: ['merlin', 'percival', 'assassin', 'morgana'],
      humanPlayerIndex: 0,
      useLakeOfAvalon: false,
    };
    const players = makeExplicitPlayers(
      ['merlin', 'percival', 'loyal_servant', 'assassin', 'morgana'],
      '5P'
    );
    const state = createInitialGameState(config, players);
    const memories = createInitialSeatMemories(players);

    for (const p of players) {
      memories[p.id].statements.push(`MEM_STMT_CANARY_5P_SEAT_${p.id}`);
      memories[p.id].notes.push(`MEM_NOTE_CANARY_5P_SEAT_${p.id}`);
    }
    state.seatMemories = memories;

    let checkedPairs = 0;
    for (const viewer of players) {
      const view = buildPlayerView(state, players, viewer.id);
      const serialized = JSON.stringify(view);
      const legalVis = calculateVisibility(viewer, players);

      for (const owner of players) {
        checkedPairs += 1;
        const roleCanary = owner.privateRoleNote!;
        const memStmtCanary = `MEM_STMT_CANARY_5P_SEAT_${owner.id}`;
        const memNoteCanary = `MEM_NOTE_CANARY_5P_SEAT_${owner.id}`;

        if (viewer.id === owner.id) {
          assert.equal(
            serialized.includes(roleCanary),
            true,
            `Viewer ${viewer.id} must see its own role canary`
          );
          assert.equal(
            serialized.includes(memStmtCanary),
            true,
            `Viewer ${viewer.id} must see its own statement memory canary`
          );
          assert.equal(
            serialized.includes(memNoteCanary),
            true,
            `Viewer ${viewer.id} must see its own note memory canary`
          );
        } else {
          const allowedByAvalonRules = legalVis.canSee.includes(owner.id);
          assert.equal(
            serialized.includes(roleCanary),
            false,
            `5P pair (viewer=${viewer.id} [${viewer.role}], owner=${owner.id} [${owner.role}]): viewer must NEVER see another seat's private role canary`
          );
          assert.equal(
            view.knownSeats.some(
              (s) => s.seatId === owner.id && s.label === legalVis.labels[owner.id]
            ),
            allowedByAvalonRules,
            `5P pair (viewer=${viewer.id} [${viewer.role}], owner=${owner.id} [${owner.role}]): legal night-sight label visibility mismatch`
          );
          assert.equal(
            serialized.includes(memStmtCanary),
            false,
            `5P pair (viewer=${viewer.id}, owner=${owner.id}): viewer must NEVER see another seat's statement memory canary`
          );
          assert.equal(
            serialized.includes(memNoteCanary),
            false,
            `5P pair (viewer=${viewer.id}, owner=${owner.id}): viewer must NEVER see another seat's note memory canary`
          );
        }
      }
    }

    assert.equal(checkedPairs, 25);
  });

  it('7-player setup: enforces per-seat role canary and memory canary isolation across all 49 (viewer, owner) pairs', () => {
    const config: GameConfig = {
      playerCount: 7,
      specialRoles: ['merlin', 'percival', 'assassin', 'mordred', 'oberon'],
      humanPlayerIndex: 0,
      useLakeOfAvalon: false,
    };
    const players = makeExplicitPlayers(
      ['merlin', 'percival', 'loyal_servant', 'loyal_servant', 'assassin', 'mordred', 'oberon'],
      '7P'
    );
    const state = createInitialGameState(config, players);
    const memories = createInitialSeatMemories(players);

    for (const p of players) {
      memories[p.id].statements.push(`MEM_STMT_CANARY_7P_SEAT_${p.id}`);
      memories[p.id].notes.push(`MEM_NOTE_CANARY_7P_SEAT_${p.id}`);
    }
    state.seatMemories = memories;

    let checkedPairs = 0;
    for (const viewer of players) {
      const view = buildPlayerView(state, players, viewer.id);
      const serialized = JSON.stringify(view);
      const legalVis = calculateVisibility(viewer, players);

      for (const owner of players) {
        checkedPairs += 1;
        const roleCanary = owner.privateRoleNote!;
        const memStmtCanary = `MEM_STMT_CANARY_7P_SEAT_${owner.id}`;
        const memNoteCanary = `MEM_NOTE_CANARY_7P_SEAT_${owner.id}`;

        if (viewer.id === owner.id) {
          assert.equal(serialized.includes(roleCanary), true);
          assert.equal(serialized.includes(memStmtCanary), true);
          assert.equal(serialized.includes(memNoteCanary), true);
        } else {
          const allowedByAvalonRules = legalVis.canSee.includes(owner.id);
          assert.equal(
            serialized.includes(roleCanary),
            false,
            `7P pair (viewer=${viewer.id} [${viewer.role}], owner=${owner.id} [${owner.role}]): viewer must NEVER see another seat's private role canary`
          );
          assert.equal(
            view.knownSeats.some(
              (s) => s.seatId === owner.id && s.label === legalVis.labels[owner.id]
            ),
            allowedByAvalonRules,
            `7P pair (viewer=${viewer.id} [${viewer.role}], owner=${owner.id} [${owner.role}]): legal night-sight label visibility mismatch`
          );
          assert.equal(
            serialized.includes(memStmtCanary),
            false,
            `7P pair (viewer=${viewer.id}, owner=${owner.id}): viewer must NEVER see another seat's statement memory canary`
          );
          assert.equal(
            serialized.includes(memNoteCanary),
            false,
            `7P pair (viewer=${viewer.id}, owner=${owner.id}): viewer must NEVER see another seat's note memory canary`
          );
        }
      }
    }

    assert.equal(checkedPairs, 49);
  });

  it('explicitly verifies Merlin, Loyal Servant, and Evil (with Mordred and Oberon) role perspectives', () => {
    const config: GameConfig = {
      playerCount: 7,
      specialRoles: ['merlin', 'assassin', 'morgana', 'mordred', 'oberon'],
      humanPlayerIndex: 0,
      useLakeOfAvalon: false,
    };
    const players = makeExplicitPlayers(
      ['merlin', 'loyal_servant', 'loyal_servant', 'assassin', 'morgana', 'mordred', 'oberon'],
      'PERSPECTIVE'
    );
    const state = createInitialGameState(config, players);

    // 1. Merlin (seat 0) sees evil (assassin=3, morgana=4, oberon=6) EXCEPT Mordred (seat 5)
    const merlinView = buildPlayerView(state, players, 0);
    assert.deepEqual(
      merlinView.knownSeats.map((s) => s.seatId),
      [3, 4, 6],
      'Merlin must see Assassin, Morgana, and Oberon, but NEVER Mordred'
    );
    assert.equal(
      merlinView.knownSeats.some((s) => s.seatId === 5),
      false,
      'Mordred must remain hidden from Merlin'
    );

    // 2. Loyal Servant (seat 1) sees no roles
    const servantView = buildPlayerView(state, players, 1);
    assert.deepEqual(servantView.knownSeats, [], 'Loyal Servant must see no roles');

    // 3. Evil seat (Assassin=seat 3) sees evil teammates (morgana=4, mordred=5) EXCEPT Oberon (seat 6)
    const assassinView = buildPlayerView(state, players, 3);
    assert.deepEqual(
      assassinView.knownSeats.map((s) => s.seatId),
      [4, 5],
      'Assassin must see Morgana and Mordred, but NEVER Oberon'
    );
    assert.equal(
      assassinView.knownSeats.some((s) => s.seatId === 6),
      false,
      'Oberon must remain hidden from other evil seats'
    );

    // 4. Oberon (seat 6) sees nobody
    const oberonView = buildPlayerView(state, players, 6);
    assert.deepEqual(oberonView.knownSeats, [], 'Oberon must see no teammates');
  });

  it('spies on mock-cedar and mock-ember adapters and verifies each call receives only its assigned single seat view', () => {
    const config: GameConfig = {
      playerCount: 5,
      specialRoles: ['merlin', 'assassin'],
      humanPlayerIndex: 0,
      useLakeOfAvalon: false,
    };
    const players = assignRoles(config);
    for (const p of players) {
      p.privateRoleNote = `ROLE_CANARY_SPY_SEAT_${p.id}`;
    }

    let state = createInitialGameState(config, players);
    for (const p of players) {
      state.seatMemories![p.id].notes.push(`MEM_CANARY_SPY_SEAT_${p.id}`);
    }

    const cedarSpy = mock.method(mockCedarAdapter, 'respond');
    const emberSpy = mock.method(mockEmberAdapter, 'respond');

    try {
      if (players[state.leaderIndex].isAI) {
        const prop = runVariantBProposal(state, players, config, PROVIDER_ADAPTERS);
        state = proposeTeam(
          {
            ...state,
            seatMemories: prop.seatMemories,
            chatHistory: prop.chatMessage ? [...state.chatHistory, prop.chatMessage] : state.chatHistory,
          },
          prop.team,
          players
        );
      } else {
        state = proposeTeam(state, [0, 1], players);
      }

      state = runRound1TableTalkExchange(state, players, config, PROVIDER_ADAPTERS);
      const r1Talk = state.round1TableTalk;
      assert.ok(r1Talk);
      assert.equal(r1Talk.quickReplies.length, 3);

      const challengeReply = r1Talk.quickReplies.find((r) => r.stance === 'challenge')!;
      state = applyRound1HumanQuickReply(
        state,
        players,
        config,
        challengeReply,
        PROVIDER_ADAPTERS
      );
      const chatLenAfterFirstReply = state.chatHistory.length;
      const votesAfterFirstReply = { ...state.round1TableTalk!.preparedVotes };
      const stateAfterDuplicateReply = applyRound1HumanQuickReply(
        state,
        players,
        config,
        r1Talk.quickReplies.find((r) => r.stance === 'support')!,
        PROVIDER_ADAPTERS
      );
      assert.equal(stateAfterDuplicateReply.chatHistory.length, chatLenAfterFirstReply);
      assert.deepEqual(stateAfterDuplicateReply.round1TableTalk!.preparedVotes, votesAfterFirstReply);

      assert.ok(cedarSpy.mock.callCount() > 0, 'mock-cedar adapter must be invoked');
      assert.ok(emberSpy.mock.callCount() > 0, 'mock-ember adapter must be invoked');

      for (const call of cedarSpy.mock.calls) {
        const view = call.arguments[0];
        assert.equal(typeof view.seatId, 'number');
        assert.equal(
          state.seatAdapters![view.seatId],
          'mock-cedar',
          `mock-cedar received view for seat ${view.seatId} which is assigned to ${state.seatAdapters![view.seatId]}`
        );
        const serialized = JSON.stringify(view);
        for (const p of players) {
          if (p.id !== view.seatId) {
            assert.equal(
              serialized.includes(`ROLE_CANARY_SPY_SEAT_${p.id}`),
              false,
              `mock-cedar call for seat ${view.seatId} leaked role canary of seat ${p.id}`
            );
            assert.equal(
              serialized.includes(`MEM_CANARY_SPY_SEAT_${p.id}`),
              false,
              `mock-cedar call for seat ${view.seatId} leaked memory canary of seat ${p.id}`
            );
          }
        }
      }

      for (const call of emberSpy.mock.calls) {
        const view = call.arguments[0];
        assert.equal(typeof view.seatId, 'number');
        assert.equal(
          state.seatAdapters![view.seatId],
          'mock-ember',
          `mock-ember received view for seat ${view.seatId} which is assigned to ${state.seatAdapters![view.seatId]}`
        );
        const serialized = JSON.stringify(view);
        for (const p of players) {
          if (p.id !== view.seatId) {
            assert.equal(
              serialized.includes(`ROLE_CANARY_SPY_SEAT_${p.id}`),
              false,
              `mock-ember call for seat ${view.seatId} leaked role canary of seat ${p.id}`
            );
            assert.equal(
              serialized.includes(`MEM_CANARY_SPY_SEAT_${p.id}`),
              false,
              `mock-ember call for seat ${view.seatId} leaked memory canary of seat ${p.id}`
            );
          }
        }
      }
    } finally {
      cedarSpy.mock.restore();
      emberSpy.mock.restore();
    }
  });

  it('verifies Variant B never calls buildBatchPrompt or enqueueBatch and is 100% deterministic for a seed', () => {
    const enqueueBatchSpy = mock.method(llmManager, 'enqueueBatch');
    resetBatchPromptCallCount();

    try {
      const runSeededSession = (seed: number) => {
        setRuntimeConfigForTesting({ seed, variant: 'B' });
        const config: GameConfig = {
          playerCount: 5,
          specialRoles: ['merlin', 'assassin'],
          humanPlayerIndex: 0,
          useLakeOfAvalon: false,
        };
        const players = assignRoles(config);
        let state = createInitialGameState(config, players);

        const prop = players[state.leaderIndex].isAI
          ? runVariantBProposal(state, players, config)
          : { team: [0, 1], chatMessage: null, seatMemories: state.seatMemories! };

        state = proposeTeam(
          {
            ...state,
            seatMemories: prop.seatMemories,
            chatHistory: prop.chatMessage ? [...state.chatHistory, prop.chatMessage] : state.chatHistory,
          },
          prop.team,
          players
        );
        state = runRound1TableTalkExchange(state, players, config);
        state = applyRound1HumanQuickReply(
          state,
          players,
          config,
          state.round1TableTalk!.quickReplies[0]
        );

        for (const memberId of state.proposedTeam) {
          if (memberId !== 0) {
            invokeSeatAdapter(state, players, memberId, { type: 'mission' });
          }
        }
        const assassin = players.find((p) => p.role === 'assassin')!;
        if (assassin.isAI) {
          invokeSeatAdapter(state, players, assassin.id, { type: 'assassinate' });
        }

        return {
          roles: players.map((p) => p.role),
          leaderIndex: state.leaderIndex,
          adapters: state.seatAdapters,
          chatTexts: state.chatHistory.map((c) => `${c.senderId}:${c.providerLabel ?? ''}:${c.text}`),
          votes: state.round1TableTalk?.preparedVotes,
        };
      };

      const run1 = runSeededSession(20261115);
      const run2 = runSeededSession(20261115);

      assert.equal(batchPromptCallCount, 0, 'Variant B must never call buildBatchPrompt');
      assert.equal(
        enqueueBatchSpy.mock.callCount(),
        0,
        'Variant B must never call llmManager.enqueueBatch'
      );
      assert.deepEqual(run1, run2, 'Same seed must produce identical roles, leader, chat, and votes');
    } finally {
      enqueueBatchSpy.mock.restore();
    }
  });
});
