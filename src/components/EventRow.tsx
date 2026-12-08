import { MaterialCommunityIcons } from '@expo/vector-icons';
import { memo } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { Pressable } from './TelemetryPressable';

import {
  formatDuration,
  formatTime,
  isOpenNap,
  type PuppyEvent,
} from '../domain';
import { careReminderDate } from '../care-follow-ups';
import { ActivityIcon } from './ActivityIcon';
import { useLocalization } from '../localization-context';
import { type Theme } from '../theme';

export const EventRow = memo(function EventRow({
  event,editable=true,
  nextDueDate,
  onEdit,
  onDelete,
  now,
  showDivider,
  theme,
}: {
  editable?:boolean;event: PuppyEvent;
  nextDueDate?: string;
  onEdit: (event: PuppyEvent) => void;
  onDelete: (event: PuppyEvent) => void;
  now: number;
  showDivider: boolean;
  theme: Theme;
}) {
  const { activityColors, eventPastLabel, locale, t } = useLocalization();
  const colors = activityColors(theme, event);
  const note = event.note?.trim();
  const timedNap = event.type === 'nap' && event.endedAt !== undefined;
  const running = isOpenNap(event);
  const duration = timedNap ? formatDuration((event.endedAt ?? now) - event.at) : null;
  const timeSummary = timedNap
    ? `${formatTime(event.at)}–${running ? t('eventRow.now') : formatTime(event.endedAt as number)} · ${duration}${running ? ` ${t('eventRow.running')}` : ''}`
    : `${formatTime(event.at)} · ${t(event.source === 'widget' ? 'eventRow.widget' : 'eventRow.app')}`;
  const pastLabel = eventPastLabel(event);
  return (
    <View
      testID={`event.${event.type}`}
      style={[
        styles.row,
        { borderBottomColor: theme.border, borderBottomWidth: showDivider ? StyleSheet.hairlineWidth : 0 },
      ]}
    >
      <View
        style={[
          styles.iconCircle,
          { backgroundColor: colors.softColor, borderRadius: theme.presentation.iconRadius },
        ]}
      >
        <ActivityIcon activity={event} theme={theme} color={colors.color} size={22} />
      </View>
      <View style={styles.copy}>
        <Text testID={`event.${event.type}.label`} numberOfLines={1} style={[styles.label, { color: theme.text }]}>{pastLabel}</Text>
        {event.estimated ? (
          <Text testID={`event.${event.type}.estimated`} style={[styles.estimated, { color: theme.text }]}>
            {t('eventRow.estimated')}
          </Text>
        ) : null}
        <Text numberOfLines={1} style={[styles.source, { color: theme.textMuted }]}>{timeSummary}</Text>
        {nextDueDate ? (
          <Text testID="event.care.nextDue" style={[styles.source, { color: theme.primary }]}>
            {t('care.due.summary', { date: new Intl.DateTimeFormat(locale, { year: 'numeric', month: 'short', day: 'numeric' }).format(careReminderDate(nextDueDate)) })}
          </Text>
        ) : null}
        {note ? (
          <View style={styles.noteRow}>
            <MaterialCommunityIcons name="note-text-outline" size={14} color={theme.primary} />
            <Text testID={`event.${event.type}.note`} numberOfLines={2} style={[styles.note, { color: theme.text }]}>{note}</Text>
          </View>
        ) : null}
      </View>
      {editable?<><Pressable
        testID={`event.${event.type}.edit`}
        accessibilityRole="button"
        accessibilityLabel={t('eventRow.edit', { activity: pastLabel })}
        accessibilityHint={event.type === 'nap'
          ? t('eventRow.editNapHint')
          : t('eventRow.editHint')}
        onPress={() => onEdit(event)}
        style={({ pressed }) => [
          styles.editButton,
          { borderRadius: theme.presentation.controlRadius },
          pressed && { backgroundColor: theme.primarySoft },
        ]}
      >
        <MaterialCommunityIcons name="pencil-outline" size={20} color={theme.textMuted} />
      </Pressable>
      <Pressable
        testID={`event.${event.type}.delete`}
        accessibilityRole="button"
        accessibilityLabel={t('eventRow.delete', { activity: pastLabel, time: formatTime(event.at) })}
        hitSlop={8}
        onPress={() => onDelete(event)}
        style={({ pressed }) => [
          styles.deleteButton,
          { borderRadius: theme.presentation.controlRadius },
          pressed && { backgroundColor: theme.primarySoft },
        ]}
      >
        <MaterialCommunityIcons name="trash-can-outline" size={20} color={theme.textMuted} />
      </Pressable></>:null}
    </View>
  );
});

const styles = StyleSheet.create({
  row: {
    minHeight: 72,
    paddingVertical: 10,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  iconCircle: {
    width: 42,
    height: 42,
    alignItems: 'center',
    justifyContent: 'center',
  },
  copy: { flex: 1, minWidth: 0 },
  label: { fontSize: 16, fontWeight: '600' },
  estimated: { fontSize: 12, lineHeight: 17, fontWeight: '600', marginTop: 2 },
  source: { fontSize: 12, lineHeight: 17, marginTop: 2 },
  noteRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 5, marginTop: 6 },
  note: { flex: 1, fontSize: 13, lineHeight: 18 },
  editButton: { width: 48, height: 48, alignItems: 'center', justifyContent: 'center' },
  deleteButton: {
    width: 48,
    height: 48,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
