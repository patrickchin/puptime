import { MaterialCommunityIcons } from '@expo/vector-icons';
import DateTimePicker from '@expo/ui/community/datetime-picker';
import { useRef, useState } from 'react';
import { Keyboard, Platform, StyleSheet, Switch, Text, View } from 'react-native';

import { careReminderDate, careReminderHour, type CareFollowUp } from '../care-follow-ups';
import { dateKey } from '../domain';
import { useLocalization } from '../localization-context';
import { CustomTimedReminderLimitError, ExactReminderAccessError } from '../reminders';
import { spacing, type Theme } from '../theme';
import { Pressable } from './TelemetryPressable';

export function CareFollowUpFields({ value, onSave, theme }: {
  value?: CareFollowUp;
  onSave: (value: CareFollowUp | null) => Promise<boolean>;
  theme: Theme;
}) {
  const { locale, t } = useLocalization();
  const [pendingDate, setPendingDate] = useState<Date | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const writing = useRef(false);
  const now = Date.now();
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const due = value ? careReminderDate(value.date) : null;
  const elapsed = due !== null && due.getTime() <= now;
  const dateLabel = due ? new Intl.DateTimeFormat(locale, { year: 'numeric', month: 'short', day: 'numeric' }).format(due) : t('care.due.add');
  const time = new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit' }).format(new Date(2000, 0, 1, careReminderHour));
  const hint = elapsed ? t('care.due.elapsed') : t('care.due.time', { time });

  const save = async (next: CareFollowUp | null) => {
    if (writing.current) return;
    writing.current = true;
    setSaving(true);
    setError('');
    try {
      if (!await onSave(next)) setError(t('notifications.timedEnable'));
    } catch (failure) {
      setError(t(failure instanceof CustomTimedReminderLimitError ? 'notifications.timedLimit'
        : failure instanceof ExactReminderAccessError ? 'notifications.exactRequired' : 'care.due.saveError'));
    } finally {
      writing.current = false;
      setSaving(false);
    }
  };

  const applyDate = (date: Date) => {
    setPendingDate(null);
    const day = dateKey(date);
    if (day === value?.date) return;
    void save({ date: day, reminder: value?.reminder === true && careReminderDate(day).getTime() > Date.now() });
  };

  return (
    <View style={styles.section}>
      <Text accessibilityRole="header" style={[styles.heading, { color: theme.text }]}>{t('care.due.title')}</Text>
      <View style={styles.row}>
        <Pressable testID="editor.care.date" accessibilityRole="button" disabled={saving}
          accessibilityLabel={due ? t('care.due.change', { date: dateLabel }) : dateLabel}
          accessibilityState={{ expanded: !!pendingDate, disabled: saving }}
          onPress={() => {
            Keyboard.dismiss();
            const tomorrow = new Date(today);
            tomorrow.setDate(tomorrow.getDate() + 1);
            setPendingDate(pendingDate ? null : due && due >= today ? due : tomorrow);
          }}
          style={({ pressed }) => [styles.date, {
            backgroundColor: pressed || pendingDate ? theme.primarySoft : theme.surface,
            borderColor: theme.border, borderRadius: theme.presentation.controlRadius, borderWidth: theme.presentation.borderWidth,
          }]}>
          <MaterialCommunityIcons accessible={false} name="calendar-outline" size={20} color={theme.primary} />
          <Text style={[styles.label, { color: theme.text }]}>{dateLabel}</Text>
        </Pressable>
        {value ? (
          <Pressable testID="editor.care.clear" accessibilityRole="button" accessibilityLabel={t('care.due.clear')}
            disabled={saving} onPress={() => { setPendingDate(null); void save(null); }}
            style={({ pressed }) => [styles.remove, { opacity: pressed ? 0.6 : 1 }]}>
            <MaterialCommunityIcons accessible={false} name="close" size={22} color={theme.textMuted} />
          </Pressable>
        ) : null}
      </View>
      {pendingDate ? (
        <>
          <DateTimePicker value={pendingDate} testID="editor.care.picker" mode="date"
            minimumDate={today} display={Platform.OS === 'ios' ? 'spinner' : 'default'}
            presentation="dialog" themeVariant={theme.isDark ? 'dark' : 'light'} locale={locale}
            accentColor={theme.primary} onDismiss={() => setPendingDate(null)}
            onValueChange={(_event, date) => {
              if (Platform.OS === 'android') applyDate(date);
              else setPendingDate(date);
            }} />
          {Platform.OS === 'ios' ? (
            <Pressable testID="editor.care.done" accessibilityRole="button" onPress={() => applyDate(pendingDate)}
              style={({ pressed }) => [styles.done, { opacity: pressed ? 0.6 : 1 }]}>
              <Text style={[styles.label, { color: theme.primary }]}>{t('common.done')}</Text>
            </Pressable>
          ) : null}
        </>
      ) : null}
      {value ? (
        <View style={[styles.row, styles.reminder]}>
          <View style={styles.copy}>
            <Text style={[styles.label, { color: theme.text }]}>{t('care.due.reminder')}</Text>
            <Text style={[styles.detail, { color: theme.textMuted }]}>{hint}</Text>
          </View>
          <Switch testID="editor.care.reminder" accessibilityLabel={t('care.due.reminder')} accessibilityHint={hint}
            value={value.reminder && !elapsed} disabled={saving || elapsed} hitSlop={8}
            onValueChange={(reminder) => void save({ date: value.date, reminder })} trackColor={{ true: theme.primary }} />
        </View>
      ) : null}
      {error ? <Text accessibilityRole="alert" style={[styles.detail, { color: theme.danger }]}>{error}</Text> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  section: { marginBottom: spacing.lg, gap: spacing.sm },
  row: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  heading: { fontSize: 14, fontWeight: '800' },
  label: { fontSize: 15, fontWeight: '700', flexShrink: 1 },
  detail: { fontSize: 13, lineHeight: 18 },
  date: { flex: 1, minHeight: 48, paddingHorizontal: 12, paddingVertical: spacing.sm, flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  remove: { width: 48, height: 48, alignItems: 'center', justifyContent: 'center' },
  done: { minHeight: 48, alignItems: 'center', justifyContent: 'center' },
  reminder: { minHeight: 48 },
  copy: { flex: 1, gap: 2 },
});
