import type { z } from 'zod';
import { DEFAULT_SETTINGS, type CharacterDesignInput, type Project, type Settings } from '../src/shared/types.js';
import { designSourceFingerprint, promptContextFingerprint } from '../src/server/design.js';
import type { agentPlanSchema } from '../src/server/validation.js';

/** Mechanically complete payload for storage/protocol tests, not a creative-quality rubric. */
export function mechanicalPlan(project: Project, settings: Settings = DEFAULT_SETTINGS): Omit<z.infer<typeof agentPlanSchema>, 'design' | 'presets'> & {
  design: CharacterDesignInput;
  presets: Array<z.infer<typeof agentPlanSchema>['presets'][number] & { interpretation: string }>;
} {
  return {
    projectId: project.id,
    sourceRevision: project.revision,
    sourceFingerprint: designSourceFingerprint(project),
    targetModel: settings.model,
    promptContextFingerprint: promptContextFingerprint(settings),
    design: {
      concept: '프로토콜 검증용 성인 캐릭터',
      naturalLanguage: settings.model.startsWith('v5') ? 'Her jacket lies open over her shirt.' : undefined,
      sourceFacts: [project.sheet || '테스트용 캐릭터'],
      inferences: [{ decision: '검은 재킷을 입는다.', reason: '입력에서 정하지 않은 의상 고정값을 테스트한다.' }],
      identity: {
        body: { description: '작은 체구의 성인 여성', tags: '1girl, adult, petite' },
        face: { description: '둥근 얼굴과 작은 코', tags: 'round face, small nose' },
        hair: { description: '분홍색 짧은 단발머리', tags: 'pink hair, short hair, bob cut' },
        eyes: { description: '짙은 갈색 눈', tags: 'brown eyes' },
        skin: { description: '옅은 피부와 볼의 주근깨', tags: 'pale skin, freckles' },
        outfit: { description: '검은 재킷과 흰 셔츠', tags: 'black jacket, white shirt' },
        accessories: { description: '별도 장신구 없음', tags: '' },
      },
      personality: {
        disposition: '차분하다.', socialBehavior: '낯선 사람과는 거리를 둔다.',
        emotionalTension: '표현하고 싶은 마음과 절제 사이에서 망설인다.',
        expressionHabits: ['입을 다문 작은 표정 변화로 반응한다.'],
      },
    },
    // This deliberately reused test expression exercises completeness, never artistic quality.
    presets: project.presets.filter(p => p.enabled).map(p => ({
      key: p.key, label: p.label, prompt: 'closed mouth, looking at viewer', framing: 'upper body',
      naturalLanguage: settings.model.startsWith('v5') ? 'She rests her fingertips on the edge of her sleeve.' : undefined,
      interpretation: `${p.label} 감정을 절제된 얼굴 변화로 표현하는 저장 검증용 설명.`,
    })),
  };
}
