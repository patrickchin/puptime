import { MaterialCommunityIcons } from '@expo/vector-icons';
import { useRef, useState } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { careActivities } from '../care-activities';
import type { EventType } from '../domain';
import { useLocalization } from '../localization-context';
import { spacing, surfaceTreatment, type Theme } from '../theme';
import { SheetModal } from './Motion';
import { Pressable } from './TelemetryPressable';

export function PetCareActions({ onLog, theme }: {
  onLog: (type: EventType, customLabel?: string) => Promise<void>;
  theme: Theme;
}) {
  const { t } = useLocalization();
  const [open, setOpen] = useState(false);
  const logging = useRef(false);

  return (
    <>
      <Pressable
        testID="quick.petCare"
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen(true)}
        style={({ pressed }) => [
          styles.open,
          surfaceTreatment(theme),
          { backgroundColor: pressed ? theme.primarySoft : theme.surfaceRaised, borderColor: theme.border },
        ]}
      >
        <MaterialCommunityIcons accessible={false} name="medical-bag" color={theme.primary} size={22} />
        <Text style={[styles.openLabel, { color: theme.text }]}>{t('care.title')}</Text>
        <MaterialCommunityIcons accessible={false} name="chevron-right" color={theme.textMuted} size={22} />
      </Pressable>

      <SheetModal visible={open} transparent onRequestClose={() => setOpen(false)}>
        <View accessibilityViewIsModal style={styles.backdrop}>
          <SafeAreaView
            edges={['bottom']}
            style={[
              styles.sheet,
              { backgroundColor: theme.surfaceRaised, borderTopLeftRadius: theme.presentation.cardRadius, borderTopRightRadius: theme.presentation.cardRadius },
            ]}
          >
            <ScrollView bounces={false} contentContainerStyle={styles.content}>
              <View style={styles.heading}>
                <Text accessibilityRole="header" style={[styles.title, { color: theme.text }]}>{t('care.log')}</Text>
                <Pressable
                  testID="quick.petCare.close"
                  accessibilityRole="button"
                  accessibilityLabel={t('quick.close')}
                  onPress={() => setOpen(false)}
                  style={({ pressed }) => [styles.close, { backgroundColor: pressed ? theme.primarySoft : 'transparent' }]}
                >
                  <MaterialCommunityIcons accessible={false} name="close" color={theme.text} size={22} />
                </Pressable>
              </View>
              <View style={styles.grid}>
                {careActivities.map(({ id, label, icon }) => {
                  const activity = t(label);
                  return (
                    <Pressable
                      key={id}
                      testID={'quick.care.' + id}
                      accessibilityRole="button"
                      accessibilityLabel={t('quick.logAction', { activity })}
                      onPress={() => {
                        if (logging.current) return;
                        logging.current = true;
                        setOpen(false);
                        void onLog('custom', activity).finally(() => { logging.current = false; });
                      }}
                      style={({ pressed }) => [
                        styles.choice,
                        {
                          backgroundColor: pressed ? theme.primarySoft : theme.surface,
                          borderColor: pressed ? theme.primary : theme.border,
                          borderWidth: theme.presentation.borderWidth,
                          borderRadius: theme.presentation.controlRadius,
                        },
                      ]}
                    >
                      <MaterialCommunityIcons accessible={false} name={icon} color={theme.primary} size={20} />
                      <Text style={[styles.choiceLabel, { color: theme.text }]}>{activity}</Text>
                    </Pressable>
                  );
                })}
              </View>
            </ScrollView>
          </SafeAreaView>
        </View>
      </SheetModal>
    </>
  );
}

const styles = StyleSheet.create({
  open: { minHeight: 52, flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: spacing.md },
  openLabel: { flex: 1, fontSize: 15, fontWeight: '700' },
  backdrop: { flex: 1, justifyContent: 'flex-end' },
  sheet: { alignSelf: 'center', width: '100%', maxWidth: 640, maxHeight: '90%' },
  content: { padding: spacing.md },
  heading: { flexDirection: 'row', alignItems: 'center', marginBottom: spacing.sm },
  title: { flex: 1, fontSize: 21, fontWeight: '800' },
  close: { width: 48, height: 48, borderRadius: 16, alignItems: 'center', justifyContent: 'center' },
  grid: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  choice: { flexBasis: '46%', flexGrow: 1, minWidth: 120, minHeight: 48, padding: spacing.sm, flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  choiceLabel: { flex: 1, fontSize: 15, fontWeight: '700' },
});
