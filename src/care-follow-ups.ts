import { careActivities } from './care-activities.ts';
import { activityKey, dateKey, type Activity } from './domain.ts';
import { languageChoices, translate } from './localization.ts';

const kinds = careActivities.filter(({ id }) => id === 'deworming' || id === 'grooming' || id === 'vaccination');
const followUpKinds = new Map(languageChoices.flatMap((language) => language === 'system' ? [] : kinds.map(({ id, label }) =>
  [activityKey({ type: 'custom', customLabel: translate(language, label) }), id] as const)));

export type CareFollowUp = { date: string; reminder: boolean };
export const careDueDatePrefix = 'careDueDate:';
export const careReminderHour = 9;

export function careFollowUpKind(activity: Activity) {
  return followUpKinds.get(activityKey(activity));
}

export function careReminderDate(date: string): Date {
  const value = new Date(date + 'T00:00:00');
  value.setHours(careReminderHour, 0, 0, 0);
  return value;
}

export function isCareDueDate(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && dateKey(careReminderDate(value)) === value;
}
