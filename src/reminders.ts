import { careReminderDate, isCareDueDate, type CareFollowUp } from './care-follow-ups';
import type { ActivityQueries } from './activity-data';
import {getCareAccess} from './care-access';
import * as Notifications from 'expo-notifications';
import { Platform } from 'react-native';
import { z } from 'zod';
import { entityId } from './entity-id';
import { localIdSchema } from './cloud/protocol';
import {getNotificationDelivery,setNotificationDelivery} from './cloud/notification-delivery';
import { refreshExactReminderScheduling } from './exact-reminders';
import { QUIET_STATUS_KIND } from './quiet-status-config';
import { updateHomeWidget } from './widgets/sync';
import { updateNotifications as updateReminders } from './notification-write-queue';

import type { ActivityKey, PuppyEvent, ScheduleEntry } from './domain';
import { translate, type AppLanguage } from './localization';
import { scheduleReminderLead, type NotificationPreferences, type ReminderLeadMinutes } from './notification-config';
import {
  POTTY_REMINDER_IDENTIFIER_PREFIX,
  REMINDER_IDENTIFIER_PREFIX,
  pottyReminderCopy,
  pottyReminderIdentifier,
  pottyReminderPlans,
  reminderCopy,
  reminderIdentifier,
  reminderTrigger,
  widgetConfirmationCopy,
} from './reminder-config';

const ROUTINE_CHANNEL_ID = 'puptime-routine';
const POTTY_CHANNEL_ID = 'puptime-potty';
const WIDGET_CHANNEL_ID = 'puptime-widget-log';
const IOS_SCHEDULED_NOTIFICATION_LIMIT = 64;

export const WIDGET_LOG_CATEGORY = 'puptimeWidgetLog';
export const ADD_NOTE_ACTION = 'puptimeAddNote';
export const EDIT_DETAILS_ACTION = 'puptimeEditDetails';
export const WIDGET_LOG_NOTIFICATION_KIND = 'widgetLog';
export const POTTY_REMINDER_NOTIFICATION_KIND = 'pottyReminder';
export const CUSTOM_TIMED_REMINDER_NOTIFICATION_KIND = 'customTimedReminder';

export type NotificationPermissionState = 'granted' | 'requestable' | 'blocked';

export type WidgetLogReference = {
  eventId?: string;
  type: ActivityKey;
  customLabel?: string;
  at: number;
};

async function ensureReminderChannel(): Promise<void> {
  if (Platform.OS !== 'android') return;
  await Notifications.setNotificationChannelAsync(ROUTINE_CHANNEL_ID, {
    name: 'Routine reminders',
    description: 'Daily reminders for your puppy’s planned activities.',
    importance: Notifications.AndroidImportance.DEFAULT,
    sound: 'default',
    vibrationPattern: [0, 250],
  });
}

async function ensurePottyChannel(): Promise<void> {
  if (Platform.OS !== 'android') return;
  await Notifications.setNotificationChannelAsync(POTTY_CHANNEL_ID, {
    name: 'Potty nudges',
    description: 'Reminders based on your puppy’s recent pee and meal logs.',
    importance: Notifications.AndroidImportance.DEFAULT,
    sound: 'default',
    vibrationPattern: [0, 250],
  });
}

async function ensureWidgetChannel(): Promise<void> {
  if (Platform.OS !== 'android') return;
  await Notifications.setNotificationChannelAsync(WIDGET_CHANNEL_ID, {
    name: 'Widget confirmations',
    description: 'Confirms activities logged from the Puptime home-screen widget.',
    importance: Notifications.AndroidImportance.DEFAULT,
    sound: 'default',
    vibrationPattern: [0, 180],
  });
}

export function configureReminderHandling(): void {
  Notifications.setNotificationHandler({
    handleNotification: async (notification) => ({
      shouldShowBanner: notification.request.content.data?.kind !== QUIET_STATUS_KIND,
      shouldShowList: true,
      shouldPlaySound: notification.request.content.data?.kind !== QUIET_STATUS_KIND,
      shouldSetBadge: false,
    }),
  });
}

function permissionAllowsNotifications(settings: Notifications.NotificationPermissionsStatus): boolean {
  return Boolean(
    settings.granted
      || settings.ios?.status === Notifications.IosAuthorizationStatus.PROVISIONAL
      || settings.ios?.status === Notifications.IosAuthorizationStatus.EPHEMERAL,
  );
}

export async function configureNotificationActions(language: AppLanguage): Promise<void> {
  await ensureWidgetChannel();
  await Notifications.setNotificationCategoryAsync(WIDGET_LOG_CATEGORY, [
    {
      identifier: ADD_NOTE_ACTION,
      buttonTitle: translate(language, 'notifications.addNote'),
      textInput: {
        submitButtonTitle: translate(language, 'notifications.saveNote'),
        placeholder: translate(language, 'notifications.notePlaceholder'),
      },
      options: { opensAppToForeground: true },
    },
    {
      identifier: EDIT_DETAILS_ACTION,
      buttonTitle: translate(language, 'notifications.editDetails'),
      options: { opensAppToForeground: true },
    },
  ]);
}

export async function getNotificationPermissionState(): Promise<NotificationPermissionState> {
  const settings = await Notifications.getPermissionsAsync();
  if (permissionAllowsNotifications(settings)) return 'granted';
  return settings.canAskAgain ? 'requestable' : 'blocked';
}

export async function requestReminderPermission(language: AppLanguage = 'en'): Promise<boolean> {
  await setNotificationDelivery(true);
  await Promise.all([ensureReminderChannel(), ensurePottyChannel(), configureNotificationActions(language)]);
  let settings = await Notifications.getPermissionsAsync();
  if (permissionAllowsNotifications(settings)) return true;
  if (!settings.canAskAgain) return false;
  settings = await Notifications.requestPermissionsAsync({
    android: {},
    ios: { allowAlert: true, allowSound: true },
  });
  return permissionAllowsNotifications(settings);
}


const customTimedDataSchema = z.strictObject({
  careEventId: localIdSchema.optional(),
  app: z.literal('com.patrickchin.puptime'),
  version: z.literal(1),
  kind: z.literal(CUSTOM_TIMED_REMINDER_NOTIFICATION_KIND),
  petId: localIdSchema,
  label: z.string().trim().min(1).max(80).refine((value) => !/[\u0000-\u001f\u007f]/.test(value)),
  at: z.number().int().positive().max(8640000000000000),
});
export type CustomTimedReminder = { id: string; petId: string; label: string; at: number; careEventId?: string };
export class CustomTimedReminderLimitError extends Error {
  constructor() { super('Remove a pending reminder before adding another.'); this.name = 'CustomTimedReminderLimitError'; }
}
export class ExactReminderAccessError extends Error {
  constructor() { super('Allow precise reminder timing in Android settings.'); this.name = 'ExactReminderAccessError'; }
}

function customTimedReminder(request: Notifications.NotificationRequest): CustomTimedReminder | null {
  const trigger = request.trigger;
  if (!trigger || !('type' in trigger) || !['date', 'timeInterval', 'calendar'].includes(trigger.type) || ('repeats' in trigger && trigger.repeats === true)) return null;
  const parsed = customTimedDataSchema.safeParse(request.content?.data);
  if (!parsed.success || !localIdSchema.safeParse(request.identifier).success) return null;
  const { app, version, kind, ...data } = parsed.data;
  return { id: request.identifier, ...data };
}

export async function listCustomTimedReminders(petId: string, now = Date.now()): Promise<CustomTimedReminder[]> {
  localIdSchema.parse(petId);
  return updateReminders(async () => (await Notifications.getAllScheduledNotificationsAsync())
    .map(customTimedReminder)
    .filter((item): item is CustomTimedReminder => !!item && item.petId === petId && item.at > now)
    .sort((left, right) => left.at - right.at || left.id.localeCompare(right.id)));
}

export async function createCustomTimedReminder(input: { id?: string; petId: string; label: string; at: number }): Promise<CustomTimedReminder | null> {
  const { id = entityId('rem'), ...content } = input;
  localIdSchema.parse(id);
  const data = customTimedDataSchema.parse({ ...content, app: 'com.patrickchin.puptime', version: 1, kind: CUSTOM_TIMED_REMINDER_NOTIFICATION_KIND });
  if (data.at <= Date.now()) throw new RangeError('Choose a future reminder time.');
  return updateReminders(async () => scheduleTimedReminder(id, data, (await Notifications.getAllScheduledNotificationsAsync()).length));
}

async function scheduleTimedReminder(
  id: string,
  data: z.infer<typeof customTimedDataSchema>,
  otherScheduledCount: number,
): Promise<CustomTimedReminder | null> {
  const access = await getCareAccess();
  if (access.ended || (data.careEventId && (!access.canLog || access.petId !== data.petId))
    || (access.expiresAt !== null && data.at >= access.expiresAt)) {
    throw new RangeError('Choose a reminder before your access ends.');
  }
  if (!await getNotificationDelivery() || !permissionAllowsNotifications(await Notifications.getPermissionsAsync())) return null;
  if (Platform.OS === 'android' && !(await refreshExactReminderScheduling())) throw new ExactReminderAccessError();
  // Keep headroom for potty reminders and routine replacement writes.
  if (otherScheduledCount >= 60) throw new CustomTimedReminderLimitError();
  if (data.at <= Date.now()) throw new RangeError('Choose a future reminder time.');
  await ensureReminderChannel();
  const scheduledId = await Notifications.scheduleNotificationAsync({
    identifier: id,
    content: { title: data.label, sound: 'default', data },
    trigger: { type: Notifications.SchedulableTriggerInputTypes.DATE, date: data.at, channelId: ROUTINE_CHANNEL_ID },
  });
  const { app, version, kind, ...reminder } = data;
  return { id: scheduledId, ...reminder };
}

type CareDateStore = Pick<ActivityQueries, 'careDueDates' | 'saveCareDueDate'>;

export function loadCareFollowUps(store: CareDateStore, petId: string): Promise<ReadonlyMap<string, CareFollowUp>> {
  return updateReminders(async () => {
    const dates = await store.careDueDates();
    const followUps = new Map(Array.from(dates, ([id, date]) => [id, { date, reminder: false }]));
    for (const request of await Notifications.getAllScheduledNotificationsAsync()) {
      const reminder = customTimedReminder(request);
      if (!reminder?.careEventId || reminder.petId !== petId) continue;
      const followUp = followUps.get(reminder.careEventId);
      if (!followUp) {
        await Notifications.cancelScheduledNotificationAsync(reminder.id);
      } else if (reminder.at > Date.now()) {
        followUp.reminder = true;
      }
    }
    return followUps;
  });
}

export function saveCareFollowUp(
  store: CareDateStore, petId: string, eventId: string, followUp: CareFollowUp | null, label: string,
): Promise<boolean> {
  return updateReminders(async () => {
    const access = await getCareAccess();
    if (!access.canLog || access.petId !== petId) throw new Error('This care record is unavailable.');
    if (followUp && !isCareDueDate(followUp.date)) throw new TypeError('Invalid care due date.');
    const scheduled = await Notifications.getAllScheduledNotificationsAsync();
    const current = scheduled.map(customTimedReminder).find((item) => item?.petId === petId && item.careEventId === eventId);
    const at = followUp?.reminder ? careReminderDate(followUp.date).getTime() : 0;
    if (current && current.at !== at) await Notifications.cancelScheduledNotificationAsync(current.id);
    await store.saveCareDueDate(eventId, followUp?.date ?? null);
    if (!at || current?.at === at) return true;
    const data = customTimedDataSchema.parse({
      petId, careEventId: eventId, label, at,
      app: 'com.patrickchin.puptime', version: 1, kind: CUSTOM_TIMED_REMINDER_NOTIFICATION_KIND,
    });
    return !!await scheduleTimedReminder(current?.id ?? entityId('rem'), data, scheduled.length - Number(!!current));
  });
}

export async function cancelCustomTimedReminder(petId: string, id: string): Promise<boolean> {
  localIdSchema.parse(petId); localIdSchema.parse(id);
  return updateReminders(async () => {
    const request = (await Notifications.getAllScheduledNotificationsAsync()).find((item) => item.identifier === id);
    if (!request) return false;
    if (customTimedReminder(request)?.petId !== petId) throw new Error('This timed reminder is unavailable.');
    await Notifications.cancelScheduledNotificationAsync(id);
    return true;
  });
}

export async function countCustomTimedReminders(): Promise<number> {
  return updateReminders(async () => (await Notifications.getAllScheduledNotificationsAsync())
    .filter((request) => customTimedReminder(request) !== null).length);
}

export async function cancelCustomTimedRemindersIfDeliveryOff(): Promise<void> {
  return updateReminders(async () => {
    const delivery=await getNotificationDelivery(),access=await getCareAccess();
    if(delivery&&!access.ended)return;
    const scheduled = await Notifications.getAllScheduledNotificationsAsync();
    await Promise.all(scheduled.filter((request) => {const reminder=customTimedReminder(request);return reminder!==null&&(!delivery||reminder.petId===access.scope);})
      .map((request) => Notifications.cancelScheduledNotificationAsync(request.identifier)));
  });
}

export async function syncPottyReminders(
  events: readonly PuppyEvent[],
  preferences: NotificationPreferences,
  language: AppLanguage = 'en',
  now = Date.now(),
): Promise<boolean> {
  const result=await updateReminders(async()=>{
  await ensurePottyChannel();

  const scheduled = await Notifications.getAllScheduledNotificationsAsync();
  const replacing = scheduled.filter((notification) => notification.identifier.startsWith(POTTY_REMINDER_IDENTIFIER_PREFIX));
  const access=await getCareAccess();
  const plans = pottyReminderPlans(events, preferences, now).filter(plan=>!access.ended&&(access.expiresAt===null||plan.at<access.expiresAt));
  const canDeliver = plans.length > 0 && await getNotificationDelivery()
    && permissionAllowsNotifications(await Notifications.getPermissionsAsync());
  if (canDeliver && Platform.OS === 'ios' && scheduled.length - replacing.length + plans.length > IOS_SCHEDULED_NOTIFICATION_LIMIT) {
    throw new CustomTimedReminderLimitError();
  }
  if (Platform.OS === 'ios') {
    // The app and extensions share one native scheduler. Publishing committed
    // state also reconciles pending widget operations and awaits OS writes.
    return {native:true,available:plans.length === 0 || canDeliver};
  }
  await Promise.all(replacing.map((notification) => Notifications.cancelScheduledNotificationAsync(notification.identifier)));
  if (plans.length === 0) return true;
  if (!canDeliver) return false;

  await Promise.all(plans.map(async (plan) => {
    const content = pottyReminderCopy(plan.kind, plan.delayMinutes, language);
    await Notifications.scheduleNotificationAsync({
      identifier: pottyReminderIdentifier(plan.kind),
      content: {
        ...content,
        sound: 'default',
        data: {
          kind: POTTY_REMINDER_NOTIFICATION_KIND,
          sourceEventId: plan.sourceEventId,
          sourceType: plan.sourceType,
        },
      },
      trigger: {
        type: Notifications.SchedulableTriggerInputTypes.DATE,
        date: plan.at,
        channelId: POTTY_CHANNEL_ID,
      },
    });
  }));

  return true;
  });
  if(typeof result==='boolean')return result;
  await updateHomeWidget([...events]);
  return result.available;
}

export async function syncScheduleReminders(
  schedule: ScheduleEntry[],
  leadMinutes: ReminderLeadMinutes | NotificationPreferences = 0,
  language: AppLanguage = 'en',
): Promise<boolean> {
  return updateReminders(async()=>{
  await ensureReminderChannel();

  const scheduled = await Notifications.getAllScheduledNotificationsAsync();
  const replacing = scheduled.filter((notification) => notification.identifier.startsWith(REMINDER_IDENTIFIER_PREFIX));
  const access=await getCareAccess();
  const reminders = schedule.filter((entry) => entry.reminder&&!access.ended);
  const canDeliver = reminders.length > 0 && await getNotificationDelivery()
    && permissionAllowsNotifications(await Notifications.getPermissionsAsync());
  if (canDeliver && Platform.OS === 'ios' && scheduled.length - replacing.length + reminders.length > IOS_SCHEDULED_NOTIFICATION_LIMIT) {
    throw new CustomTimedReminderLimitError();
  }
  await Promise.all(replacing.map((notification) => Notifications.cancelScheduledNotificationAsync(notification.identifier)));
  if (reminders.length === 0) return true;
  if (!canDeliver) return false;

  const plans=reminders.flatMap<{identifier:string;content:ReturnType<typeof reminderCopy>;trigger:Notifications.DailyTriggerInput|Notifications.DateTriggerInput}>(entry=>{
    const lead=typeof leadMinutes==='number'?leadMinutes:scheduleReminderLead(entry.type,leadMinutes);
    const content=reminderCopy(entry,language,lead),time=reminderTrigger(entry,lead);
    if(access.expiresAt===null)return [{identifier:reminderIdentifier(entry),content,trigger:{type:Notifications.SchedulableTriggerInputTypes.DAILY,...time,channelId:ROUTINE_CHANNEL_ID}}];
    const dates:Date[]=[];let date=new Date();date.setHours(time.hour,time.minute,0,0);
    if(date.getTime()<=Date.now())date.setDate(date.getDate()+1);
    while(date.getTime()<access.expiresAt&&dates.length<48){dates.push(new Date(date));date.setDate(date.getDate()+1);}
    return dates.map(date=>({identifier:`${reminderIdentifier(entry)}-${date.getTime()}`,content,trigger:{type:Notifications.SchedulableTriggerInputTypes.DATE,date:date.getTime(),channelId:ROUTINE_CHANNEL_ID}}));
  }).sort((a,b)=>('date' in a.trigger?Number(a.trigger.date):0)-('date' in b.trigger?Number(b.trigger.date):0));
  const capacity=Platform.OS==='ios'?Math.max(0,IOS_SCHEDULED_NOTIFICATION_LIMIT-(scheduled.length-replacing.length)):plans.length;
  await Promise.all(plans.slice(0,capacity).map(async plan=>{
    await Notifications.scheduleNotificationAsync({...plan,content:{...plan.content,sound:'default'}});
  }));

  return true;
  });
}

export async function showWidgetLogConfirmation(
  reference: WidgetLogReference,
  language: AppLanguage = 'en',
): Promise<boolean> {
  await configureNotificationActions(language);
  const settings = await Notifications.getPermissionsAsync();
  if (!permissionAllowsNotifications(settings)) return false;
  const content = widgetConfirmationCopy(reference.type, language, reference.customLabel);
  await Notifications.scheduleNotificationAsync({
    identifier: `puptime-widget-${reference.eventId ?? `${reference.at}-${reference.type}`}`,
    content: {
      ...content,
      sound: 'default',
      categoryIdentifier: WIDGET_LOG_CATEGORY,
      data: {
        kind: WIDGET_LOG_NOTIFICATION_KIND,
        type: reference.type,
        at: reference.at,
        ...(reference.eventId ? { eventId: reference.eventId } : {}),
      },
    },
    trigger: Platform.OS === 'android'
      ? { channelId: WIDGET_CHANNEL_ID }
      : null,
  });
  return true;
}
