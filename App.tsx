import {BlurTargetView} from 'expo-blur';
import {OnboardingSpotlight,type SpotlightRect} from './src/components/OnboardingSpotlight';
import {OnboardingDesignPreview,type OnboardingDraft} from './src/screens/OnboardingDesignPreview';
import * as Haptics from 'expo-haptics';
import * as Notifications from 'expo-notifications';
import { StatusBar } from 'expo-status-bar';
import { initializeAppTelemetry, productTelemetry, flushAppTelemetry } from './src/telemetry';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator,Alert, Appearance, AppState, BackHandler, Linking, Modal, Platform, StyleSheet,Text,useColorScheme, View } from 'react-native';
import { Pressable } from './src/components/TelemetryPressable';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';

import { BottomNav } from './src/components/BottomNav';
import {SideNavigation,type AppTab} from './src/components/SideNavigation';
import {ScreenTransition} from './src/components/Motion';
import {MaterialCommunityIcons} from '@expo/vector-icons';
import { ThemePicker } from './src/components/ThemePicker';
import { Toast } from './src/components/Toast';
import { careFollowUpKind, type CareFollowUp } from './src/care-follow-ups';
import type { ActivityCustomizations } from './src/activity-customization';
import { CsvImportError } from './src/export';
import { pickEventsCsv } from './src/share-export';
import { LocalizationProvider } from './src/localization-context';
import {
  localizedEventPastLabel,
  resolveLanguage,
  translate,
  type LanguagePreference,
} from './src/localization';
import {
  createEvent,
  activityKey,
  DEFAULT_WIDGET_ACTIONS,
  isQuickEventType,
  normalizeNote,
  resolveNapState,
  type ActivityKey,
  type EventType,
  type PuppyEvent,
  type PuppyEventChanges,
  type ScheduleEntry,
} from './src/domain';
import { InsightsScreen } from './src/screens/InsightsScreen';
import { LearnScreen } from './src/screens/LearnScreen';
import { LogScreen, type LogEditRequest } from './src/screens/LogScreen';
import { OnboardingScreen } from './src/screens/OnboardingScreen';
import {FirstLaunchScreen,loadInitialSetup} from './src/screens/FirstLaunchScreen';
import type {FirstLaunchProgress} from './src/first-launch';
import type { FinishOnboardingOptions } from './src/onboarding';
import { ScheduleScreen } from './src/screens/ScheduleScreen';
import { SettingsScreen } from './src/screens/SettingsScreen';
import { PuppyIdentity } from './src/components/PuppyIdentity';
import {PetsScreen,PuppyProfileScreen} from './src/screens/PetsScreen';
import {SharePuppyScreen} from './src/screens/SharePuppyScreen';
import {SharedPuppiesScreen} from './src/screens/SharedPuppiesScreen';
import {shareIdSchema} from './src/sharing';
import {LogViewSwitch} from './src/components/LogViewSwitch';
import {NotificationsScreen} from './src/screens/NotificationsScreen';
import { AccountScreen } from './src/screens/AccountScreen';
import { useCloud } from './src/cloud/use-cloud';
import {getNotificationDelivery,setNotificationDelivery} from './src/cloud/notification-delivery';
import {getQuietStatusEnabled,setQuietStatusEnabled,syncQuietStatus} from './src/quiet-status';
import {QUIET_STATUS_KIND} from './src/quiet-status-config';
import {getActivityData as defaultGetActivityData,getActivityPetId as defaultGetActivityPetId,getEventHistoryData as defaultGetEventHistoryData,type ActivityQueries,type EventHistoryData} from './src/activity-data';
import {EventHistoryScreen} from './src/screens/EventHistoryScreen';
import { TimelineScreen } from './src/screens/TimelineScreen';
import {
  ADD_NOTE_ACTION,
  configureNotificationActions,
  configureReminderHandling,
  getNotificationPermissionState,
  POTTY_REMINDER_NOTIFICATION_KIND,
  CUSTOM_TIMED_REMINDER_NOTIFICATION_KIND,
  cancelCustomTimedRemindersIfDeliveryOff,
  loadCareFollowUps,
  saveCareFollowUp,
  ExactReminderAccessError,
  requestReminderPermission,
  syncPottyReminders,
  syncScheduleReminders,
  WIDGET_LOG_NOTIFICATION_KIND,
  type NotificationPermissionState,
} from './src/reminders';
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  type NotificationPreferences,
} from './src/notification-config';
import * as defaultStorage from './src/storage';
import {EventsImportError,EventsStorageError} from './src/storage';
import {useAccountSnapshot} from './src/cloud/use-account-snapshot';
import {CareSessionHost,useCareSession} from './src/care-session';

import { lightTheme, resolveTheme, type ThemePreference } from './src/theme';
import { acknowledgePendingWidgetEvents, readPendingWidgetEvents, updateHomeWidget } from './src/widgets/sync';
import { requestExactReminderAccess, refreshExactReminderScheduling } from './src/exact-reminders';

configureReminderHandling();

const nativeApp = Platform.OS !== 'web';

export default function App(){return <CareSessionHost><ActiveJournal/></CareSessionHost>;}
function ActiveJournal(){const session=useCareSession();return <PuptimeApp key={session.key} conversationalOnboarding={Platform.OS!=='web'}/>;}

export function PuptimeApp({conversationalOnboarding=false}:{conversationalOnboarding?:boolean}={}) {
  const careSession=useCareSession(),care=careSession.selection;
  const {appendEvents,appendWidgetEvents,toggleNap,reconcileNaps,completeOnboarding,loadActivityCustomizations,importEvents,loadEvents,loadCustomActivities,loadLanguagePreference,loadNotificationPreferences,loadSchedule,loadThemePreference,loadWidgetActions,removeEvent,saveSchedule,saveScheduleEntry,removeScheduleEntry,saveCustomActivity,saveLanguagePreference,saveNotificationPreferences,saveThemePreference,saveWidgetActions,shouldShowOnboarding,updateEvent}=careSession.runtime?.storage??defaultStorage;
  const getActivityData=careSession.runtime?async()=>careSession.runtime!.activity:defaultGetActivityData;
  const getActivityPetId=careSession.runtime?async()=>careSession.runtime!.petId:defaultGetActivityPetId;
  const getEventHistoryData=careSession.runtime?async()=>careSession.runtime!.history:defaultGetEventHistoryData;
  const colorScheme = useColorScheme();
  const [themePreference, setThemePreference] = useState<ThemePreference>('system');
  const [languagePreference, setLanguagePreference] = useState<LanguagePreference>('system');
  const [preferencePicker, setPreferencePicker] = useState<'theme' | 'language' | null>(null);
  const [settingsVisible, setSettingsVisible] = useState(false);
  const [historyVisible,setHistoryVisible]=useState(false);
  const [sharingKind,setSharingKind]=useState<'household'|'temporary'>('household');
  const [sharedView,setSharedView]=useState<{id?:string;token?:string}|null>(null);
  useEffect(()=>{
    const open=(url:string)=>{try{const link=new URL(url);if(link.protocol==='puptime:'&&link.hostname==='care'){const id=shareIdSchema.parse(link.searchParams.get('invite'));setSharedView({id,token:link.hash.slice(1)||undefined});}}catch{}};
    void Linking.getInitialURL().then(url=>{if(url)open(url);});
    const subscription=Linking.addEventListener('url',event=>open(event.url));return()=>subscription.remove();
  },[]);
  const [drawerOpen,setDrawerOpen]=useState(false);
  const [showSpotlight,setShowSpotlight]=useState(false);
  const [spotlightTarget,setSpotlightTarget]=useState<SpotlightRect|null>(null);
  const blurTarget=useRef<View>(null);
  const spotlightContainer=useRef<View>(null);
  const measureQuickActions=useCallback((rect:SpotlightRect)=>{
    spotlightContainer.current?.measureInWindow((x,y)=>{
      const next={...rect,x:rect.x-x,y:rect.y-y};
      setSpotlightTarget(current=>current&&current.x===next.x&&current.y===next.y&&current.width===next.width&&current.height===next.height?current:next);
    });
  },[]);
  const [onboardingVisible, setOnboardingVisible] = useState<boolean | null>(null);
  const [guideOpenedFromSettings, setGuideOpenedFromSettings] = useState(false);
  const [navigationHistory, setNavigationHistory] = useState<Array<AppTab | 'settings'>>([]);
  const [firstLaunch,setFirstLaunch]=useState<FirstLaunchProgress|null>(null);
  const [startupFailed,setStartupFailed]=useState(false);
  const startupLoading=useRef(false);
  const [initialOnboardingCheck]=useState(()=>shouldShowOnboarding().catch(()=>false));
  const theme = resolveTheme(themePreference, colorScheme);
  const language = resolveLanguage(languagePreference);
  const languageRef = useRef(language);
  languageRef.current = language;
  const [tab, setTab] = useState<AppTab>('log');
  const [events, setEvents] = useState<PuppyEvent[]>([]);
  const [napAdjustments,setNapAdjustments]=useState<PuppyEvent[]>([]);
  const [activity,setActivity]=useState<ActivityQueries>();
  const [eventHistory,setEventHistory]=useState<EventHistoryData>();
  const [petId,setPetId]=useState<string>();
  const [careFollowUps,setCareFollowUps]=useState<ReadonlyMap<string,CareFollowUp>>(() => new Map());
  const activityRef=useRef<ActivityQueries|undefined>(undefined);
  const [refreshToken,setRefreshToken]=useState(0);
  const [eventCount,setEventCount]=useState(0);
  const [lockedEvents,setLockedEvents]=useState<Set<string>>(new Set());
  const canEditEvent=useCallback((event:PuppyEvent)=>!lockedEvents.has(event.id),[lockedEvents]);
  const refreshGeneration=useRef(0);
  const [customActivities, setCustomActivities] = useState<string[]>([]);
  const [activityCustomizations, setActivityCustomizations] = useState<ActivityCustomizations>({});
  const [schedule, setSchedule] = useState<ScheduleEntry[]>([]);
  const [widgetActions, setWidgetActions] = useState<ActivityKey[]>([...DEFAULT_WIDGET_ACTIONS]);
  const [notificationPreferences, setNotificationPreferences] = useState<NotificationPreferences>({
    ...DEFAULT_NOTIFICATION_PREFERENCES,
  });
  const [notificationPermission, setNotificationPermission] = useState<NotificationPermissionState>('requestable');
  const [notificationDelivery,setDelivery]=useState(false);
  const [quietStatusEnabled,setQuietStatus]=useState(false);
  const [undoState, setUndoState] = useState<{ event: PuppyEvent; message: string; restore?: PuppyEvent } | null>(null);
  const [editRequest, setEditRequest] = useState<LogEditRequest | null>(null);
  const handledNotificationResponses = useRef(new Set<string>());
  const onboardingChecked = useRef(false);

  useEffect(() => {
    void initializeAppTelemetry();
    productTelemetry.setForeground(AppState.currentState === 'active');
    const subscription = AppState.addEventListener('change', state => {
      productTelemetry.setForeground(state === 'active');
      if (state !== 'active') flushAppTelemetry();
    });
    const timer = setInterval(() => productTelemetry.checkpoint('checkpoint'), 15_000);
    return () => { clearInterval(timer); subscription.remove(); productTelemetry.setForeground(false); };
  }, []);


  const showSaveError = useCallback(() => {
    productTelemetry.capture('app_error', { error_code: 'local_write_failed' });
    Alert.alert(translate(language, 'app.saveErrorTitle'), translate(language, 'app.saveErrorBody'));
  }, [language]);
  const showLoadError = useCallback(() => {
    productTelemetry.capture('app_error', { error_code: 'local_read_failed' });
    Alert.alert(translate(languageRef.current, 'app.loadErrorTitle'), translate(languageRef.current, 'app.loadErrorBody'));
  }, []);

  const refresh = useCallback(async () => {
    const generation=++refreshGeneration.current;
    const [data,nextPetId,history]=await Promise.all([getActivityData(),getActivityPetId(),getEventHistoryData()]);
    activityRef.current=data;
    const pending = await readPendingWidgetEvents();
    if (pending.length) {
      await appendWidgetEvents(pending);
      await acknowledgePendingWidgetEvents(pending);
    }
    let nextEvents:PuppyEvent[],count:number;
    if(data){const [latest,summary]=await Promise.all([data.latestEvents(),data.summary()]);nextEvents=latest;count=summary.eventCount;}
    else{nextEvents=await loadEvents();count=nextEvents.length;}
    if(careSession.isCurrent()&&resolveNapState(nextEvents).kind==='conflict'&&care?.permission!=='view'&&(!care?.expiresAt||care.expiresAt>Date.now())) {
      const corrected=await reconcileNaps();
      if(corrected.length&&careSession.isCurrent()) {
        setNapAdjustments(previous=>[...previous.filter(event=>!corrected.some(next=>next.id===event.id)),...corrected]);
      }
      // Another refresh may have performed the same recovery first.
      nextEvents=data?await data.latestEvents():await loadEvents();
    }
    if(generation!==refreshGeneration.current)return nextEvents;
    setActivity(data);
    setEventHistory(history);
    setPetId(nextPetId);
    setEvents(nextEvents);
    if(careSession.runtime&&care){
      const rows=await careSession.runtime.database.read(sql=>sql.getAllAsync<{record_id:string}>("SELECT record_id FROM local_sync_records WHERE json_extract(body,'$.kind')='event' AND json_extract(body,'$.editable')=0"));
      setLockedEvents(new Set(rows.map(row=>(JSON.parse(row.record_id) as string[])[2])));
    }
    setEventCount(count);
    setRefreshToken(value=>value+1);
    const nextCustomActivities = await loadCustomActivities(nextEvents);
    setCustomActivities(nextCustomActivities);
    const [nextSchedule, nextWidgetActions, nextTheme, nextLanguagePreference, nextNotificationPreferences, nextPermission, nextActivityCustomizations,nextDelivery,nextQuietStatus] = await Promise.all([
      loadSchedule(),
      loadWidgetActions(nextCustomActivities),
      loadThemePreference(),
      loadLanguagePreference(),
      loadNotificationPreferences(),
      getNotificationPermissionState(),
      loadActivityCustomizations(),
      getNotificationDelivery(),
      getQuietStatusEnabled(),
    ]);
    if(generation!==refreshGeneration.current)return nextEvents;
    setSchedule(nextSchedule);
    setWidgetActions(nextWidgetActions);
    setThemePreference(nextTheme);
    setLanguagePreference(nextLanguagePreference);
    setNotificationPreferences(nextNotificationPreferences);
    setNotificationPermission(nextPermission);
    setDelivery(nextDelivery);
    setQuietStatus(nextQuietStatus);
    setActivityCustomizations(current=>JSON.stringify(current)===JSON.stringify(nextActivityCustomizations)?current:nextActivityCustomizations);
    if(!careSession.isCurrent())return nextEvents;
    if (nativeApp && data && nextPetId) {
      await cancelCustomTimedRemindersIfDeliveryOff().catch(() => undefined);
      const followUps = await loadCareFollowUps(data, nextPetId)
        .catch(async () => new Map(Array.from(await data.careDueDates(), ([id,date]) => [id,{date,reminder:false}])))
        .catch(() => undefined);
      if (followUps && generation === refreshGeneration.current && careSession.isCurrent()) setCareFollowUps(followUps);
    }
    // Exact access revocation cancels OS alarms but preserves Expo's request
    // store. Restore those requests before replacing current routine/potty plans.
    await refreshExactReminderScheduling().catch(() => undefined);
    void Promise.all([
      syncScheduleReminders(
        nextSchedule,
        nextNotificationPreferences,
        resolveLanguage(nextLanguagePreference),
      ).catch(() => undefined),
      syncPottyReminders(
        nextEvents,
        nextNotificationPreferences,
        resolveLanguage(nextLanguagePreference),
      ).catch(() => undefined),
      updateHomeWidget(nextEvents,nextPetId).catch(() => undefined),

    ]).then(syncQuietStatus).catch(() => undefined);
    return nextEvents;
  }, []);

  const refreshCommittedState=useCallback(async()=>{
    try{await refresh();}
    catch{showLoadError();}
  },[refresh,showLoadError]);
  const cloud=useCloud(refreshCommittedState);
  const accountState=useAccountSnapshot(cloud.controller);
  const [accessExpired,setAccessExpired]=useState(!!care&&care.expiresAt!==null&&care.expiresAt<=Date.now());
  useEffect(()=>{if(!care?.expiresAt)return;const timer=setTimeout(()=>setAccessExpired(true),Math.max(0,Math.min(2147483647,care.expiresAt-Date.now())));return()=>clearTimeout(timer);},[care?.expiresAt]);
  useEffect(()=>{
    if(care&&careSession.runtime)void careSession.runtime.database.read(sql=>sql.getFirstAsync("SELECT value FROM metadata WHERE key='care_blocked' AND value='1'")).then(blocked=>{if(blocked)setAccessExpired(true);}).catch(()=>{});
  },[care,careSession.runtime]);
  const accessEnded=!!care&&(accessExpired||['account-deleted','forbidden','account-mismatch','auth-required','conflict'].includes(accountState?.problem??''));
  useEffect(()=>{if(accessEnded)void refreshCommittedState();},[accessEnded,refreshCommittedState]);


  useEffect(() => {
    productTelemetry.setScreen(onboardingVisible === null ? 'startup' : onboardingVisible ? 'onboarding' : preferencePicker === 'theme' ? 'theme_picker' : preferencePicker === 'language' ? 'language_picker' : historyVisible ? 'log_history' : settingsVisible ? 'settings' : tab==='sharing'||tab==='puppyProfile'?'pets':tab);
  }, [onboardingVisible, preferencePicker, historyVisible, settingsVisible, tab]);

  const openJournal=useCallback(async()=>{
    if(startupLoading.current)return;
    startupLoading.current=true;setStartupFailed(false);
    try{
      let setup:FirstLaunchProgress|null;
      if(nativeApp){setup=care?null:await loadInitialSetup();await refresh();}
      else{
        const shown=await initialOnboardingCheck;
        try{await refresh();}catch{showLoadError();}
        setup=shown?{step:'welcome',puppyName:'My puppy'}:null;
      }
      setFirstLaunch(setup);setOnboardingVisible(setup!==null);onboardingChecked.current=true;
    }catch{productTelemetry.capture('app_error',{error_code:'local_read_failed'});setStartupFailed(true);}
    finally{startupLoading.current=false;}
  },[refresh,initialOnboardingCheck,showLoadError]);

  useEffect(() => {
    let mounted = true;
    const reload = async () => {
      try {
        await refresh();
      } catch {
        if (mounted) {
          showLoadError();
        }
      }
    };
    void openJournal();
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active' && onboardingChecked.current) void reload();
    });
    return () => {
      mounted = false;
      subscription.remove();
    };
  }, [openJournal, refresh, showLoadError]);

  useEffect(() => {
    Appearance.setColorScheme(themePreference === 'system' ? 'unspecified' : theme.isDark ? 'dark' : 'light');
  }, [theme.isDark, themePreference]);

  const navigateToTab = (nextTab: AppTab) => {
    setDrawerOpen(false);
    setHistoryVisible(false);
    setSettingsVisible(false);
    setNavigationHistory([]);
    setTab(nextTab);
  };

  const openSettings = () => {
    setNavigationHistory(history => [...history, tab]);
    setSettingsVisible(true);
  };
  const openTab = (nextTab: AppTab) => {
    if (!settingsVisible && nextTab === tab) return;
    setNavigationHistory(history => [...history, settingsVisible ? 'settings' : tab]);
    setSettingsVisible(false);
    setTab(nextTab);
  };
  const goBack = () => {
    const destination = navigationHistory.at(-1);
    setNavigationHistory(history => history.slice(0, -1));
    setSettingsVisible(destination === 'settings');
    if (destination !== 'settings') setTab(destination ?? 'log');
  };

  useEffect(() => {
    if (onboardingVisible !== false) return;
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      if(showSpotlight){setShowSpotlight(false);return true;}
      if(drawerOpen){setDrawerOpen(false);return true;}
      if(historyVisible){setHistoryVisible(false);return true;}
      if (preferencePicker !== null) {
        setPreferencePicker(null);
        return true;
      }
      if (settingsVisible || navigationHistory.length) {
        goBack();
        return true;
      }
      if (tab !== 'log') {
        setTab('log');
        return true;
      }
      return false;
    });
    return () => subscription.remove();
  }, [showSpotlight,drawerOpen,historyVisible,onboardingVisible, preferencePicker, navigationHistory, settingsVisible, tab]);

  useEffect(() => {
    configureNotificationActions(language).catch(() => undefined);
  }, [language]);

  useEffect(() => {
    const received = Notifications.addNotificationReceivedListener(notification => {
      if (notification.request.content.data?.kind !== QUIET_STATUS_KIND) void syncQuietStatus().catch(() => undefined);
    });
    return () => received.remove();
  }, []);

  const handleNotificationResponse = useCallback(async (response: Notifications.NotificationResponse) => {
    const data = response.notification.request.content.data;
    if (nativeApp && data?.kind === CUSTOM_TIMED_REMINDER_NOTIFICATION_KIND) {
      setNavigationHistory([]);setDrawerOpen(false);setHistoryVisible(false);setSettingsVisible(false);
      if (!care && typeof data.careEventId === 'string' && data.petId === await defaultGetActivityPetId()) {
        const event = await (await defaultGetActivityData())?.getEvent(data.careEventId);
        if (event && careFollowUpKind(event)) {
          setTab('log');setEditRequest({eventId:event.id});return;
        }
      }
      setTab('notifications');return;
    }
    if (data?.kind === POTTY_REMINDER_NOTIFICATION_KIND || data?.kind === QUIET_STATUS_KIND) {
      setHistoryVisible(false);
      setSettingsVisible(false);
      setNavigationHistory([]);
      setTab('log');
      return;
    }
    if (data?.kind !== WIDGET_LOG_NOTIFICATION_KIND) return;
    const responseKey = [
      response.notification.request.identifier,
      response.actionIdentifier,
      response.notification.date,
      response.userText ?? '',
    ].join(':');
    if (handledNotificationResponses.current.has(responseKey)) return;
    handledNotificationResponses.current.add(responseKey);

    await initialOnboardingCheck.catch(() => false);
    const nextEvents = await refresh();
    const eventId = typeof data.eventId === 'string' ? data.eventId : undefined;
    const type = isQuickEventType(data.type) || (typeof data.type === 'string' && data.type.startsWith('custom:')) ? data.type : undefined;
    const at = typeof data.at === 'number' ? data.at : undefined;
    const dataSource=activityRef.current;
    const requested=eventId&&dataSource?await dataSource.getEvent(eventId):nextEvents.find(candidate=>candidate.id===eventId);
    const candidates=!requested&&type&&at!==undefined&&dataSource
      ?await dataSource.eventsBetween(Math.max(-8640000000000000,at-60000),Math.min(8640000000000001,at+60001))
      :nextEvents;
    const event = requested
      ?? (type && at !== undefined
        ? candidates.find((candidate) => (
            activityKey(candidate) === type
            && (
              (candidate.source === 'widget' && Math.abs(candidate.at - at) < 60_000)
              || (typeof candidate.endedAt === 'number' && Math.abs(candidate.endedAt - at) < 60_000)
            )
          ))
        : undefined);
    if (!event) return;

    if (response.actionIdentifier === ADD_NOTE_ACTION && response.userText?.trim()) {
      await updateEvent(event.id, { note: normalizeNote(response.userText) });
      await refreshCommittedState();
    }
    setHistoryVisible(false);
    setSettingsVisible(false);
    setNavigationHistory([]);
    setTab('log');
    setEditRequest({
      eventId: event.id,
      focusNote: response.actionIdentifier === ADD_NOTE_ACTION && !response.userText?.trim(),
    });
  }, [care, initialOnboardingCheck, refresh, refreshCommittedState]);

  useEffect(() => {
    const initialResponse = Notifications.getLastNotificationResponse();
    if (initialResponse) {
      void handleNotificationResponse(initialResponse)
        .catch(showSaveError)
        .finally(() => Notifications.clearLastNotificationResponse());
    }
    const subscription = Notifications.addNotificationResponseReceivedListener((response) => {
      void handleNotificationResponse(response)
        .catch(showSaveError)
        .finally(() => Notifications.clearLastNotificationResponse());
    });
    return () => subscription.remove();
  }, [handleNotificationResponse, showSaveError]);

  useEffect(() => {
    if (!undoState) return;
    const timer = setTimeout(() => setUndoState(null), 4_500);
    return () => clearTimeout(timer);
  }, [undoState]);

  const displayPastLabel = (event: PuppyEvent) => activityCustomizations[activityKey(event)]?.name ?? localizedEventPastLabel(language, event);

  const persistLogEvent = async (type: EventType, customLabel?: string) => {
    if (!nativeApp && type === 'custom' && customLabel) setCustomActivities(await saveCustomActivity(customLabel));
    const now = Date.now();
    if (type === 'nap') {
      const {event,previous}=await toggleNap('app',now);
      productTelemetry.capture('app_log_action',{action:previous?'nap_end':'create',activity_type:'nap',source:'app',result:'success'});
      setUndoState({event,...(previous?{restore:previous}:{}),message:translate(language,previous?'app.napEnded':'app.napStarted')});
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(()=>undefined);
      await refreshCommittedState();setShowSpotlight(false);return;
    }
    const event = createEvent(type, 'app', now, customLabel);
    await appendEvents([event],{restoreCustomActivities:type==='custom'});
    productTelemetry.capture('app_log_action', { action: 'create', activity_type: type, source: 'app', result: 'success' });
    setUndoState({
      event,
      message: translate(language, 'app.logged', { activity: displayPastLabel(event) }),
    });
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => undefined);
    await refreshCommittedState();
    setShowSpotlight(false);
  };

  const logEvent = (type: EventType, customLabel?: string) => {
    return persistLogEvent(type, customLabel).catch(() => {
      productTelemetry.capture('app_log_action', { action: 'create', activity_type: type, source: 'app', result: 'error' });
      showSaveError();
    });
  };

  const deleteEvent = async (event: PuppyEvent) => {
    await removeEvent(event.id);
    setNapAdjustments(previous=>previous.filter(nap=>nap.id!==event.id));
    productTelemetry.capture('app_log_action', { action: 'delete', activity_type: event.type, result: 'success' });
    await refreshCommittedState();
  };

  const importActivity = async () => {
    try {
      const incoming = await pickEventsCsv();
      if (incoming === null) return;
      const result = await importEvents(incoming);
      productTelemetry.capture('app_log_action', { action: 'import', count: result.imported, result: 'success' });
      setUndoState(null);
      await refreshCommittedState();
      Alert.alert(translate(language, 'insights.importedTitle'), translate(language, 'insights.importedBody', {
        imported: result.imported,
        skipped: result.skipped,
      }));
    } catch (error) {
      productTelemetry.capture('app_error', { error_code: error instanceof CsvImportError ? 'import_invalid_csv'
        : error instanceof EventsImportError ? 'import_nap_conflict'
          : error instanceof EventsStorageError ? 'import_read_failed' : 'import_failed' });
      const body = error instanceof CsvImportError
        ? 'insights.invalidCsvBody'
        : error instanceof EventsImportError
          ? 'insights.importNapConflictBody'
          : error instanceof EventsStorageError
            ? 'app.loadErrorBody'
            : 'insights.importErrorBody';
      Alert.alert(translate(language, 'insights.importErrorTitle'), translate(language, body));
    }
  };

  const saveEventDetails = async (
    event: PuppyEvent,
    changes: PuppyEventChanges,
  ) => {
    const restoreCustomActivities=!!((changes.type??event.type)==='custom'&&changes.customLabel&&activityKey({type:'custom',customLabel:changes.customLabel})!==activityKey(event));
    if (!nativeApp && restoreCustomActivities && changes.customLabel) {
      setCustomActivities(await saveCustomActivity(changes.customLabel));
    }
    await updateEvent(event.id,changes,{restoreCustomActivities});
    if('endedAt' in changes)setNapAdjustments(previous=>previous.filter(nap=>nap.id!==event.id));
    productTelemetry.capture('app_log_action', { action: 'update', activity_type: changes.type ?? event.type, result: 'success' });
    if (restoreCustomActivities && !customActivities.some(label => activityKey({ type: 'custom', customLabel: label }) === activityKey({ type: 'custom', customLabel: changes.customLabel }))) {
      productTelemetry.capture('app_log_action', { action: 'custom_activity_create', activity_type: 'custom', result: 'success' });
    }
    Haptics.selectionAsync().catch(() => undefined);
    await refreshCommittedState();
  };

  const persistUndo = async () => {
    if (!undoState) return;
    if (undoState.restore) await appendEvents([undoState.restore]);
    else await removeEvent(undoState.event.id);
    productTelemetry.capture('app_log_action', { action: 'undo', activity_type: undoState.event.type, result: 'success' });
    setUndoState(null);
    Haptics.selectionAsync().catch(() => undefined);
    await refreshCommittedState();
  };

  const undo = () => {
    void persistUndo().catch(showSaveError);
  };

  const applySavedSchedule = async (nextSchedule: ScheduleEntry[]) => {
    setSchedule(nextSchedule);
    try {
      const synced = await syncScheduleReminders(
        nextSchedule,
        notificationPreferences,
        language,
      );
      await syncQuietStatus();
      if (!synced && nextSchedule.some((entry) => entry.reminder)) {
        Alert.alert(translate(language, 'app.routineSaved'), translate(language, 'app.notificationsOff'));
      }
    } catch {
      Alert.alert(translate(language, 'app.routineSaved'), translate(language, 'app.reminderError'));
    }
  };
  const refreshCommittedSchedule=async()=>{
    try{await applySavedSchedule(await loadSchedule());}
    catch{showLoadError();}
  };
  const changeSchedule = async (nextSchedule:ScheduleEntry[]) => {await saveSchedule(nextSchedule);await refreshCommittedSchedule();};
  const changeScheduleEntry = async (entry:ScheduleEntry,original?:ScheduleEntry) => {await saveScheduleEntry(entry,original);await refreshCommittedSchedule();};
  const deleteScheduleEntry = async (id:string) => {await removeScheduleEntry(id);await refreshCommittedSchedule();};

  const chooseTheme = (preference: ThemePreference) => {
    saveThemePreference(preference)
      .then(() => {
        setThemePreference(preference);
        setPreferencePicker(null);
        Haptics.selectionAsync().catch(() => undefined);
        updateHomeWidget(events).catch(() => undefined);
      })
      .catch(() => Alert.alert(translate(language, 'settings.saveErrorTitle'), translate(language, 'settings.saveErrorBody')));
  };

  const chooseLanguage = (preference: LanguagePreference) => {
    saveLanguagePreference(preference)
      .then(() => {
        setLanguagePreference(preference);
        setPreferencePicker(null);
        Haptics.selectionAsync().catch(() => undefined);
        void Promise.all([
          configureNotificationActions(resolveLanguage(preference)),
          syncScheduleReminders(
            schedule,
            notificationPreferences,
            resolveLanguage(preference),
          ),
          syncPottyReminders(
            events,
            notificationPreferences,
            resolveLanguage(preference),
          ),
          updateHomeWidget(events),
        ]).then(syncQuietStatus).catch(() => undefined);
      })
      .catch(() => Alert.alert(translate(language, 'settings.saveErrorTitle'), translate(language, 'settings.saveErrorBody')));
  };

  const changeWidgetActions = useCallback(async (nextActions: ActivityKey[]) => {
    await saveWidgetActions(nextActions);
    setWidgetActions(nextActions);
    await updateHomeWidget(events).catch(() => undefined);
  }, [events]);

  const changeNotificationPreferences = async (nextPreferences: NotificationPreferences) => {
    await saveNotificationPreferences(nextPreferences);
    setNotificationPreferences(nextPreferences);
    await Promise.all([
      syncScheduleReminders(
        schedule,
        nextPreferences,
        language,
      ),
      syncPottyReminders(events, nextPreferences, language),
      updateHomeWidget(events).catch(() => undefined),
    ]);
    await syncQuietStatus();
  };

  const requestNotifications = async (requirePreciseTiming = false, includeReminderTiming = true) => {
    let granted:boolean;
    try{granted=await requestReminderPermission(language);}
    finally{
      const [permission,delivery]=await Promise.all([getNotificationPermissionState(),getNotificationDelivery()]);
      setNotificationPermission(permission);setDelivery(delivery);
    }
    if (granted) {
      let precise = true;
      if (includeReminderTiming && Platform.OS === 'android' && !(await refreshExactReminderScheduling())) {
        const openSettings = await new Promise<boolean>(resolve => {
          Alert.alert(translate(language, 'notifications.exactTitle'), translate(language, 'notifications.exactExplain'), [
            { text: translate(language, 'schedule.notNow'), style: 'cancel', onPress: () => resolve(false) },
            { text: translate(language, 'schedule.openSettings'), onPress: () => resolve(true) },
          ], { cancelable: true, onDismiss: () => resolve(false) });
        });
        precise = openSettings && await requestExactReminderAccess();
      }
      if (requirePreciseTiming && !precise) throw new ExactReminderAccessError();
      await Promise.all([
        syncScheduleReminders(
          schedule,
          notificationPreferences,
          language,
        ),
        syncPottyReminders(events, notificationPreferences, language),
        updateHomeWidget(events).catch(() => undefined),
      ]);
      await syncQuietStatus();
    }
    return granted;
  };
  const changeCareFollowUp = async (event: PuppyEvent, value: CareFollowUp | null): Promise<boolean> => {
    if (!activity || !petId || !careSession.isCurrent() || care?.permission === 'view' || !canEditEvent(event)) {
      throw new Error('This care record is unavailable.');
    }
    if (value?.reminder && !careFollowUps.get(event.id)?.reminder && !await requestNotifications(true)) return false;
    try {
      return await saveCareFollowUp(activity, petId, event.id, value,
        translate(language, 'care.due.notification', { activity: displayPastLabel(event) }));
    } finally {
      await refreshCommittedState();
    }
  };

  const requestOnboardingNotifications = async () => {
    try { return await requestNotifications(true); }
    catch (error) {
      await changeNotificationDelivery(false);
      throw error;
    }
  };

  const changeNotificationDelivery=async(enabled:boolean)=>{
    if(enabled){await requestNotifications();return;}
    await setNotificationDelivery(false);setDelivery(false);
    await syncQuietStatus();
    await Promise.all([
      ...(nativeApp?[cancelCustomTimedRemindersIfDeliveryOff()]:[]),
      syncScheduleReminders(schedule,notificationPreferences,language),
      syncPottyReminders(events,notificationPreferences,language),
      updateHomeWidget(events),
    ]);
    await refreshCommittedState();
  };

  const changeQuietStatus=async(enabled:boolean)=>{
    try { await setQuietStatusEnabled(enabled); }
    finally {
      setQuietStatus(await getQuietStatusEnabled());
      await updateHomeWidget(events);
    }
  };

  const finishOnboarding = async (options?:FinishOnboardingOptions) => {
    if(nativeApp&&guideOpenedFromSettings){
      setOnboardingVisible(false);
      setGuideOpenedFromSettings(false);
      setSettingsVisible(true);
      return;
    }
    try {
      await completeOnboarding(nativeApp?options:undefined);
      if(nativeApp)await refresh();
      setFirstLaunch(null);
      setOnboardingVisible(false);
      setGuideOpenedFromSettings(false);
      navigateToTab('log');
    } catch {
      Alert.alert(translate(language, 'settings.saveErrorTitle'), translate(language, 'settings.saveErrorBody'));
    }
  };

  const finishConversationalOnboarding=async(draft:OnboardingDraft)=>{
    // Completion is last: a failed write keeps the draft on screen for retry.
    await saveSchedule(draft.schedule);
    await saveNotificationPreferences(draft.notifications);
    await completeOnboarding({puppyName:draft.puppyName});
    await refresh();
    setFirstLaunch(null);setOnboardingVisible(false);setGuideOpenedFromSettings(false);
    navigateToTab('log');setShowSpotlight(draft.showGuide);
    if(draft.sharingKind){
      setShowSpotlight(false);setSharingKind(draft.sharingKind);
      setTab('sharing');setNavigationHistory(['log']);
    }
  };

  const screen = useMemo(() => {
    if(historyVisible&&eventHistory)return <EventHistoryScreen data={eventHistory} cloud={cloud} theme={theme} refreshToken={refreshToken} onBack={()=>setHistoryVisible(false)} onRestored={()=>{void refreshCommittedState();}}/>;
    if (settingsVisible) {
      return (
        <SettingsScreen
          {...{showHeader:!nativeApp,onBackupsRestored:refreshCommittedState,onOpenHistory:eventHistory?()=>setHistoryVisible(true):undefined,notificationDelivery:nativeApp?notificationDelivery:undefined,
            onNotificationDeliveryChange:changeNotificationDelivery,routineReminderCount:schedule.filter(entry=>entry.reminder).length,
            onOpenSchedule:()=>openTab('schedule'),onOpenPets:()=>openTab('pets'),
            onOpenNotifications:()=>openTab('notifications'),
            onImport:importActivity,eventCount}}
          theme={theme}
          themePreference={themePreference}
          languagePreference={languagePreference}
          widgetActions={widgetActions}
          customActivities={customActivities}
          notificationPreferences={notificationPreferences}
          notificationPermission={notificationPermission}
          onBack={goBack}
          cloudHandle={cloud}
          onOpenAccount={()=>openTab('account')}
          onOpenPicker={setPreferencePicker}
          onWidgetActionsChange={changeWidgetActions}
          onNotificationPreferencesChange={changeNotificationPreferences}
          onRequestNotificationPermission={requestNotifications}
          onOpenSystemSettings={() => {
            Linking.openSettings().catch(() => undefined);
          }}
          onOpenGuide={() => {
            setSettingsVisible(false);
            setGuideOpenedFromSettings(true);
            setOnboardingVisible(true);
          }}
        />
      );
    }
    if(tab==='account')return <AccountScreen cloud={cloud} theme={theme} eventCount={eventCount} onBack={goBack} onOpenActivity={()=>navigateToTab('log')}/>;
    if(tab==='sharing')return <SharePuppyScreen cloud={cloud} theme={theme} initialKind={sharingKind} onBack={goBack} onOpenAccount={()=>openTab('account')}/>;
    if(tab==='puppyProfile')return care?null:<PuppyProfileScreen theme={theme} cloud={cloud} onShare={()=>{
      setSharingKind('household');openTab('sharing');
    }}/>;
    if(tab==='pets')return <PetsScreen theme={theme} cloud={cloud} shared={!!care} onOpenProfile={()=>{
      if(care){void careSession.leave().catch(()=>Alert.alert(translate(language,'sharing.error')));return;}
      openTab('puppyProfile');
    }} onOpenAccount={()=>openTab('account')} onOpenJournal={()=>navigateToTab('log')}/>;
    if(tab==='notifications')return <NotificationsScreen theme={theme} petId={petId} notificationPreferences={notificationPreferences}
      notificationPermission={notificationPermission} notificationDelivery={notificationDelivery}
      quietStatusEnabled={quietStatusEnabled} onQuietStatusChange={nativeApp?changeQuietStatus:undefined}
      onRequestQuietStatusPermission={()=>requestNotifications(false,false)}
      onTimedRemindersChange={refreshCommittedState}
      routineReminderCount={schedule.filter(entry=>entry.reminder).length}
      onNotificationPreferencesChange={changeNotificationPreferences} onRequestNotificationPermission={requestNotifications}
      onNotificationDeliveryChange={changeNotificationDelivery} onOpenSystemSettings={()=>{void Linking.openSettings().catch(()=>undefined);}}
      schedule={schedule} onScheduleChange={changeSchedule}
      onOpenSchedule={()=>openTab('schedule')} onOpenPet={()=>openTab('pets')}/>;
    if (tab === 'learn') return <LearnScreen showHeader={!nativeApp} theme={theme} />;
    if (tab === 'timeline') return <TimelineScreen showHeader={!nativeApp} events={events} activity={activity} refreshToken={refreshToken} schedule={schedule} theme={theme} />;
    if (tab === 'insights') return <InsightsScreen showHeader={!nativeApp} events={events} activity={activity} refreshToken={refreshToken} customActivities={customActivities} theme={theme} />;
    if (tab === 'schedule') {
      return (
        <ScheduleScreen
          readOnly={!!care&&(care.kind==='temporary'||care.permission==='view')}
          showHeader={!nativeApp}
          events={events}
          activity={activity}
          refreshToken={refreshToken}
          schedule={schedule}
          customActivities={customActivities}
          onChange={changeSchedule}
          onSaveEntry={changeScheduleEntry}
          onRemoveEntry={deleteScheduleEntry}
          onRequestReminderPermission={requestNotifications}
          theme={theme}
        />
      );
    }
    return (
      <LogScreen
        napAdjustments={napAdjustments}
        onDismissNapAdjustment={id=>setNapAdjustments(previous=>previous.filter(event=>event.id!==id))}
        canEditEvent={care?canEditEvent:undefined}
        readOnly={care?.permission==='view'}
        showHeader={!nativeApp}
        onQuickActionsLayout={measureQuickActions}
        events={events}
        activity={activity}
        history={eventHistory}
        cloud={cloud}
        onHistoryRestored={()=>{void refreshCommittedState();}}
        refreshToken={refreshToken}
        customActivities={customActivities}
        editRequest={editRequest}
        onEditRequestHandled={() => setEditRequest(null)}
        onLog={logEvent}
        onSave={saveEventDetails}
        careFollowUps={careFollowUps}
        onSaveCareFollowUp={nativeApp && activity && petId && care?.permission !== 'view' ? changeCareFollowUp : undefined}
        onDelete={deleteEvent}
        onOpenSettings={openSettings}
        theme={theme}
      />
    );
  }, [
    changeWidgetActions,
    cloud,
    canEditEvent,
    careFollowUps,
    customActivities,
    activityCustomizations,
    editRequest,
    events,
    napAdjustments,
    activity,
    eventHistory,
    historyVisible,
    petId,
    refreshCommittedState,
    refreshToken,
    language,
    languagePreference,
    notificationPermission,
    notificationDelivery,
    quietStatusEnabled,
    notificationPreferences,
    schedule,
    settingsVisible,
    navigationHistory,
    sharingKind,
    careSession,
    eventCount,
    tab,
    theme,
    themePreference,
    widgetActions,
  ]);

  if(accessEnded)return <SafeAreaProvider><LocalizationProvider language={language} customizations={activityCustomizations}><SafeAreaView style={[styles.container,{backgroundColor:theme.background,padding:24,justifyContent:'center'}]}>
    <Text accessibilityRole="header" style={[styles.navigationTitle,{color:theme.text}]}>{translate(language,'sharing.ended')}</Text>
    <Pressable accessibilityRole="button" testID="shared.switchEnded" onPress={()=>setSharedView({})} style={styles.startupRetry}><Text style={[styles.startupText,{color:theme.primary}]}>{translate(language,'sharing.sharedTitle')}</Text></Pressable>
    <Pressable accessibilityRole="button" testID="shared.leaveEnded" onPress={()=>{void careSession.leave();}} style={styles.startupRetry}><Text style={[styles.startupText,{color:theme.primary}]}>{translate(language,'sharing.ownPuppy')}</Text></Pressable>
    <Modal visible={sharedView!==null} animationType="slide" presentationStyle="pageSheet" onRequestClose={()=>setSharedView(null)}>
      {sharedView?<SafeAreaProvider><SharedPuppiesScreen key={sharedView.id??'list'} cloud={cloud} theme={theme} initialShareId={sharedView.id} inviteToken={sharedView.token} onBack={()=>setSharedView(null)}/></SafeAreaProvider>:null}
    </Modal>
  </SafeAreaView></LocalizationProvider></SafeAreaProvider>;
  return (
    <SafeAreaProvider>
      <LocalizationProvider language={language} customizations={activityCustomizations}>
        <SafeAreaView
          style={[styles.container, { backgroundColor: conversationalOnboarding&&onboardingVisible&&!guideOpenedFromSettings?lightTheme.primary:theme.background }]}
          edges={conversationalOnboarding&&onboardingVisible&&!guideOpenedFromSettings?[]:nativeApp||settingsVisible||onboardingVisible ? ['top', 'bottom', 'left', 'right'] : ['top', 'left', 'right']}
        >
          <StatusBar style={theme.isDark ? 'light' : 'dark'} />
          <View ref={spotlightContainer} collapsable={false} style={styles.screen}>
          <BlurTargetView ref={blurTarget} style={styles.screen}>
          <SideNavigation open={drawerOpen} enabled={onboardingVisible===false} tab={tab} settingsVisible={settingsVisible} theme={theme}
            onOpen={()=>setDrawerOpen(true)} onClose={()=>setDrawerOpen(false)} onChange={navigateToTab} onSettings={()=>{setHistoryVisible(false);setNavigationHistory([tab]);setSettingsVisible(true);}} onAccount={()=>openTab('account')}>
          {nativeApp&&onboardingVisible===false&&!historyVisible&&(settingsVisible||(tab!=='account'&&tab!=='sharing'))?<View style={styles.navigationHeader}>
            <Pressable testID={settingsVisible?'settings.back':navigationHistory.length?'nav.back':'nav.open'} accessibilityRole="button"
              accessibilityLabel={translate(language,settingsVisible||navigationHistory.length>0?'settings.back':'nav.open')}
              onPress={()=>{if(settingsVisible||navigationHistory.length)goBack();else setDrawerOpen(true);}}
              style={({pressed})=>[styles.menuButton,{backgroundColor:pressed?theme.primarySoft:theme.surface,borderRadius:theme.presentation.controlRadius}]}>
              <MaterialCommunityIcons accessible={false} name={settingsVisible||navigationHistory.length>0?'arrow-left':'menu'} size={25} color={theme.primary} accessibilityElementsHidden importantForAccessibility="no"/>
            </Pressable>
            <Text testID="nav.title" accessibilityRole="header" maxFontSizeMultiplier={1.5} style={[styles.navigationTitle,{color:theme.text,minWidth:70}]}>{translate(language,settingsVisible?'settings.title':tab==='notifications'?'notifications.title':tab==='learn'?'learn.title':tab==='puppyProfile'?'pets.manageProfile':tab==='account'?'account.title':tab==='sharing'?'sharing.title':`nav.${tab}`)}</Text>
            {settingsVisible||(tab!=='pets'&&tab!=='puppyProfile')?<PuppyIdentity theme={theme} onPress={()=>openTab('pets')}/>:null}
          </View>:null}
          <ScreenTransition screenKey={onboardingVisible?'onboarding':historyVisible?'history':settingsVisible?'settings':tab}>
            {onboardingVisible === null ? nativeApp?<View testID="setup.loading" style={styles.startup}>
              {startupFailed?<>
                <Text testID="setup.loadError" accessibilityRole="alert" style={[styles.startupText,{color:theme.text}]}>{translate(language,'setup.loadError')}</Text>
                <Pressable testID="setup.retry" accessibilityRole="button" onPress={()=>{cloud.retry?.();void openJournal();}} style={[styles.startupRetry,{backgroundColor:theme.primary}]}><Text style={[styles.startupText,{color:theme.onPrimary}]}>{translate(language,'setup.retry')}</Text></Pressable>
              </>:<><ActivityIndicator color={theme.primary}/><Text style={[styles.startupText,{color:theme.textMuted}]}>{translate(language,'setup.loading')}</Text></>}
            </View>:null : onboardingVisible ? guideOpenedFromSettings?(
              <OnboardingScreen
                theme={theme}
                mode={guideOpenedFromSettings?'replay':'first-run'}
                notificationPermission={notificationPermission}
                onAllowNotifications={requestOnboardingNotifications}
                onOpenSystemSettings={() => Linking.openSettings().catch(() => undefined)}
                onFinish={finishOnboarding}
                onBack={() => {
                  if (!guideOpenedFromSettings) return false;
                  setOnboardingVisible(false);
                  setGuideOpenedFromSettings(false);
                  setSettingsVisible(true);
                  return true;
                }}
              />
            ):firstLaunch?conversationalOnboarding?<OnboardingDesignPreview cloud={cloud} onOpenShared={()=>setSharedView({})} onFinish={finishConversationalOnboarding} onAllowNotifications={requestOnboardingNotifications} onDisableNotifications={()=>changeNotificationDelivery(false)}/>:<FirstLaunchScreen progress={firstLaunch} cloud={cloud} theme={theme} notificationPermission={notificationPermission} onAllowNotifications={requestOnboardingNotifications} onDisableNotifications={()=>changeNotificationDelivery(false)} onOpenSystemSettings={()=>{void Linking.openSettings().catch(()=>undefined);}} onFinish={finishOnboarding}/>:null : screen}
            {nativeApp&&onboardingVisible===false&&!historyVisible&&!settingsVisible&&(tab==='log'||tab==='timeline')?<LogViewSwitch tab={tab} theme={theme} onChange={navigateToTab}/>:null}
            {!onboardingVisible && undoState ? (
              <Toast
                bottom={nativeApp&&(tab==='log'||tab==='timeline')?104:12}
                message={undoState.message}
                onEdit={() => {
                  setSettingsVisible(false);
                  setNavigationHistory([]);
                  setTab('log');
                  setEditRequest({ eventId: undoState.event.id });
                  setUndoState(null);
                }}
                onUndo={undo}
                theme={theme}
              />
            ) : null}
          </ScreenTransition>
          {!nativeApp&&onboardingVisible === false && !settingsVisible ? (
            <SafeAreaView edges={['bottom']} style={{ backgroundColor: theme.nav }}>
              <BottomNav tab={tab==='notifications'||tab==='pets'||tab==='account'||tab==='sharing'||tab==='puppyProfile'?'log':tab} onChange={navigateToTab} theme={theme} />
            </SafeAreaView>
          ) : null}
          </SideNavigation>
          </BlurTargetView>
          {showSpotlight&&spotlightTarget&&onboardingVisible===false?<OnboardingSpotlight target={spotlightTarget} blurTarget={blurTarget} theme={theme} onDismiss={()=>setShowSpotlight(false)}/>:null}
          </View>
          <ThemePicker
            visible={preferencePicker !== null}
            mode={preferencePicker ?? 'theme'}
            selected={themePreference}
            selectedLanguage={languagePreference}
            colorScheme={colorScheme}
            theme={theme}
            onSelect={chooseTheme}
            onSelectLanguage={chooseLanguage}
            onClose={() => setPreferencePicker(null)}
          />
          <Modal visible={sharedView!==null} animationType="slide" presentationStyle="pageSheet" allowSwipeDismissal onRequestClose={()=>setSharedView(null)}>
            {sharedView?<SafeAreaProvider><SharedPuppiesScreen key={sharedView.id??"list"} cloud={cloud} theme={theme} initialShareId={sharedView.id} inviteToken={sharedView.token} onBack={()=>setSharedView(null)}/></SafeAreaProvider>:null}
          </Modal>
        </SafeAreaView>
      </LocalizationProvider>
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  screen: { flex: 1 },
  navigationHeader:{minHeight:60,paddingHorizontal:20,paddingVertical:6,flexDirection:'row',alignItems:'center',gap:8,flexWrap:'wrap'},
  menuButton:{minHeight:48,minWidth:48,alignItems:'center',justifyContent:'center'},
  navigationTitle:{fontSize:20,lineHeight:28,fontWeight:'700',flex:1,minWidth:70},
  startup:{flex:1,alignItems:'center',justifyContent:'center',padding:24,gap:16},
  startupText:{fontSize:16,lineHeight:24,textAlign:'center'},
  startupRetry:{minHeight:48,paddingHorizontal:24,paddingVertical:12,borderRadius:12},
});
