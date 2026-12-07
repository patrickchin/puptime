import { activityKey, type Activity } from './domain.ts';
import { languageChoices, translate, type MessageKey } from './localization.ts';

export const careActivities = [
  { id: 'deworming', label: 'care.deworming', icon: 'pill' },
  { id: 'grooming', label: 'care.grooming', icon: 'content-cut' },
  { id: 'vaccination', label: 'care.vaccination', icon: 'needle' },
  { id: 'vetVisit', label: 'care.vetVisit', icon: 'stethoscope' },
  { id: 'medication', label: 'care.medication', icon: 'medical-bag' },
  { id: 'fleaTick', label: 'care.fleaTick', icon: 'shield-bug-outline' },
] as const satisfies readonly { id: string; label: MessageKey; icon: string }[];

const careKeys = new Set(languageChoices.flatMap((language) => {
  if (language === 'system') return [];
  return careActivities.map(({ label }) => activityKey({ type: 'custom', customLabel: translate(language, label) }));
}));

export function isCareActivity(activity: Activity): boolean {
  return activity.type === 'custom' && careKeys.has(activityKey(activity));
}
