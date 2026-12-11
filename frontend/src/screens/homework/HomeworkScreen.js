import { useCallback, useMemo, useState } from 'react';
import { ActivityIndicator, Pressable, SectionList, StyleSheet, Text, View } from 'react-native';
import { Button } from '../../components/ui/Button';
import { Icon } from '../../components/ui/Icon';
import { Card, IconTile, ThemedRefreshControl } from '../../components/ui/Layout';
import { Appear, CountUp, ProgressBar } from '../../components/ui/Motion';
import { ErrorState, LoadingState } from '../../components/ui/States';
import { homeworkApi } from '../../data/api';
import { useAsyncAction } from '../../hooks/useAsyncAction';
import { usePagedList } from '../../hooks/usePagedList';
import { useResource } from '../../hooks/useResource';
import { homeworkActions } from '../../services/actions';
import { resources } from '../../services/resources';
import { useTheme } from '../../theme/ThemeProvider';
import { addDays, dayName } from '../../utils/format';
import { HomeworkRow } from './HomeworkRow';

const GROUPS = [
  ['Overdue', (item, today) => item.due < today, 'warn', 'danger'],
  ['Due today', (item, today) => item.due === today, 'bell', 'warning'],
  ['Due tomorrow', (item, today) => item.due === addDays(today, 1), 'today', 'tint'],
  ['This week', (item, today) => item.due > addDays(today, 1) && item.due <= addDays(today, 7), 'plan', 'tint'],
  ['Later', (item, today) => item.due > addDays(today, 7), 'clock', 'textSecondary'],
];

const loadDonePage = (page) => homeworkApi.page('done', page);

/**
 * Homework: a summary card (what's left, how the week is going, Add homework), the open homework
 * grouped by when it's due, and finished homework folded away under Done until it's opened.
 */
export function HomeworkScreen({ navigation }) {
  const { colors, layout } = useTheme();
  const summary = useResource(resources.homeworkSummary);
  const open = useResource(resources.homeworkOpen);
  const done = usePagedList(loadDonePage);
  const [showDone, setShowDone] = useState(false);
  const toggle = useAsyncAction(homeworkActions.toggleDone);
  const remove = useAsyncAction(homeworkActions.remove);
  const busy = toggle.pending || remove.pending;
  const today = summary.data?.today;
  const doneCount = done.total ?? done.items.length;

  const sections = useMemo(() => {
    if (!today || !open.data) return [];
    const groups = GROUPS.map(([title, test, icon, tone]) => ({ key: title, title, icon, tone, data: open.data.filter((item) => test(item, today)) })).filter((group) => group.data.length);
    const finished = doneCount ? [{ key: 'done', title: 'Done', icon: 'check', tone: 'success', meta: String(doneCount), data: showDone ? done.items : [], collapsible: true }] : [];
    return [...groups, ...finished];
  }, [done.items, doneCount, open.data, showDone, today]);

  const renderItem = useCallback(
    ({ item, index }) => (
      <Appear delay={Math.min(index, 6) * 40}>
        <HomeworkRow item={item} today={today} onToggle={toggle.execute} onDelete={remove.execute} disabled={busy} />
      </Appear>
    ),
    [today, toggle.execute, remove.execute, busy],
  );

  const renderSectionHeader = useCallback(
    ({ section }) => (
      <SectionHeader
        title={section.title}
        icon={section.icon}
        tone={section.tone}
        meta={section.meta ?? String(section.data.length)}
        expanded={section.collapsible ? showDone : undefined}
        onPress={section.collapsible ? () => setShowDone((shown) => !shown) : undefined}
      />
    ),
    [showDone],
  );

  const refresh = useCallback(() => {
    summary.refresh();
    open.refresh();
    done.reload();
  }, [done, open, summary]);

  if (summary.isLoading || open.isLoading) return <LoadingState />;
  if ((summary.error && !summary.data) || (open.error && !open.data)) return <ErrorState error={summary.error ?? open.error} onRetry={refresh} />;

  return (
    <SectionList
      testID="homework-screen"
      style={{ backgroundColor: colors.background }}
      contentContainerStyle={[styles.content, { maxWidth: layout.maxContentWidth }]}
      sections={sections}
      keyExtractor={(item, index) => item.id ?? String(index)}
      renderItem={renderItem}
      stickySectionHeadersEnabled={false}
      renderSectionHeader={renderSectionHeader}
      ListHeaderComponent={<Summary summary={summary.data} open={open.data} onAdd={() => navigation.navigate('NewHomework')} />}
      ListFooterComponent={done.error ? <ErrorState error={done.error} onRetry={done.retry} /> : showDone && done.loading ? <ActivityIndicator style={styles.footer} /> : null}
      onEndReached={showDone ? done.loadMore : undefined}
      onEndReachedThreshold={0.4}
      refreshControl={<ThemedRefreshControl refreshing={summary.isRefreshing || open.isRefreshing} onRefresh={refresh} />}
      initialNumToRender={12}
      windowSize={7}
    />
  );
}

/** What's left to do, the week's progress, and the Add homework button, in one card. */
function Summary({ summary, open, onAdd }) {
  const { colors } = useTheme();
  const { today, dueThisWeek, doneThisWeek } = summary;
  const overdue = open.filter((item) => item.due < today).length;
  const next = open.find((item) => item.due >= today);
  const clear = open.length === 0;
  const week = doneThisWeek + dueThisWeek;

  return (
    <Card style={styles.summary} testID="homework-summary">
      <View style={styles.summaryTop}>
        <IconTile name={clear ? 'check' : 'homework'} color={clear ? colors.success : colors.tint} size={46} />
        <View style={styles.flex}>
          {clear ? (
            <Text style={[styles.headline, { color: colors.text }]}>All caught up</Text>
          ) : (
            <View style={styles.headlineRow}>
              <CountUp value={open.length} style={[styles.headline, { color: colors.text }]} />
              <Text style={[styles.headlineUnit, { color: colors.textSecondary }]}>to do</Text>
            </View>
          )}
          <Text style={[styles.subline, { color: colors.textSecondary }]}>
            {clear ? (
              'Nothing pending. Add homework when your teacher sets it.'
            ) : (
              <>
                {overdue ? <Text style={{ color: colors.danger, fontWeight: '700' }}>{overdue} overdue</Text> : null}
                {overdue && next ? ' · ' : ''}
                {next ? `Next due ${dayName(next.due, today)}` : ''}
              </>
            )}
          </Text>
        </View>
      </View>

      {week ? (
        <View style={styles.week}>
          <View style={styles.weekLabels}>
            <Text style={[styles.weekTitle, { color: colors.text }]}>This week</Text>
            <Text style={[styles.weekCount, { color: colors.textSecondary }]}>
              {doneThisWeek} of {week} done
            </Text>
          </View>
          <ProgressBar progress={doneThisWeek / week} color={colors.success} track={colors.fill} height={8} />
        </View>
      ) : null}

      <Button title="Add homework" icon="plus" variant="primary" block onPress={onAdd} testID="add-homework" />
    </Card>
  );
}

/** A group heading. Give `onPress` (and `expanded`) to make it open and close its group. */
function SectionHeader({ title, meta, icon, tone, onPress, expanded }) {
  const { colors } = useTheme();
  const color = colors[tone] ?? colors.tint;
  const content = (
    <>
      {icon ? <IconTile name={icon} color={color} size={24} /> : null}
      <Text style={[styles.sectionTitle, { color: tone === 'danger' ? colors.danger : colors.text }]} accessibilityRole={onPress ? undefined : 'header'}>
        {title}
      </Text>
      {meta ? (
        <View style={[styles.metaPill, { backgroundColor: colors.fill }]}>
          <Text style={[styles.metaText, { color: colors.textSecondary }]}>{meta}</Text>
        </View>
      ) : null}
      {onPress ? (
        <View style={{ transform: [{ rotate: expanded ? '90deg' : '0deg' }] }}>
          <Icon name="chevron" size={18} color={colors.textTertiary} />
        </View>
      ) : null}
    </>
  );
  if (!onPress) return <View style={styles.sectionHeader}>{content}</View>;
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityState={{ expanded }}
      accessibilityLabel={`${title}, ${meta}. ${expanded ? 'Hide' : 'Show'}`}
      style={({ pressed }) => [styles.sectionHeader, { opacity: pressed ? 0.6 : 1 }]}
      testID="homework-done-toggle"
    >
      {content}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  content: { paddingHorizontal: 14, paddingTop: 12, paddingBottom: 32, width: '100%', alignSelf: 'center' },
  flex: { flex: 1 },
  summary: { gap: 16, marginBottom: 4 },
  summaryTop: { flexDirection: 'row', alignItems: 'center', gap: 14 },
  headlineRow: { flexDirection: 'row', alignItems: 'baseline', gap: 6 },
  headline: { fontSize: 24, fontWeight: '900' },
  headlineUnit: { fontSize: 15, fontWeight: '700' },
  subline: { fontSize: 13, lineHeight: 18, marginTop: 2 },
  week: { gap: 7 },
  weekLabels: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'baseline' },
  weekTitle: { fontSize: 13, fontWeight: '700' },
  weekCount: { fontSize: 12.5, fontWeight: '600', fontVariant: ['tabular-nums'] },
  sectionHeader: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingTop: 18, paddingBottom: 10, paddingHorizontal: 2 },
  sectionTitle: { fontSize: 17, fontWeight: '800', flex: 1 },
  metaPill: { paddingHorizontal: 8, paddingVertical: 3, borderRadius: 999 },
  metaText: { fontSize: 12, fontWeight: '700' },
  footer: { marginVertical: 16 },
});
