import { createBottomTabNavigator } from '@react-navigation/bottom-tabs';
import { useEffect, useId, useState } from 'react';
import { Animated, Platform, StyleSheet, View } from 'react-native';
import Svg, { Defs, LinearGradient, Stop, Text as SvgText } from 'react-native-svg';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Icon } from '../components/ui/Icon';
import { nativeDriver, useReducedMotion } from '../components/ui/Motion';
import { useResource } from '../hooks/useResource';
import { resources } from '../services/resources';
import { HabitsScreen } from '../screens/habits/HabitsScreen';
import { HomeworkScreen } from '../screens/homework/HomeworkScreen';
import { PlanScreen } from '../screens/plan/PlanScreen';
import { ProgressScreen } from '../screens/progress/ProgressScreen';
import { TodayScreen } from '../screens/today/TodayScreen';
import { useTheme } from '../theme/ThemeProvider';
import { HeaderAvatar } from './HeaderAvatar';
import { SectionPage } from './SectionPage';

const FONT_SIZE = 24;
const FONT_WEIGHT = 'bold';
/** SVG text does not inherit the app's font; without this the web draws titles in a serif. */
const FONT_FAMILY = Platform.OS === 'web' ? "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif" : undefined;
/**
 * The dark theme's hero colours are deep, for white text on cards. As text on the black
 * background they are too dim, so titles use lighter shades of the same purples (over 6:1).
 */
const DARK_TITLE_COLORS = ['#8B7CFF', '#A78BFA', '#E879F9'];

function GradientTitle({ title }) {
  const { colors, scheme } = useTheme();
  const stops = scheme === 'dark' ? DARK_TITLE_COLORS : colors.hero;
  const rawId = useId().replace(/[^a-zA-Z0-9]/g, '');
  const id = `hg${rawId}`;
  const approxWidth = title.length * FONT_SIZE * 0.62;
  return (
    <View style={{ height: FONT_SIZE + 8, width: approxWidth }}>
      <Svg width={approxWidth} height={FONT_SIZE + 8}>
        <Defs>
          <LinearGradient id={id} x1="0" y1="0" x2="1" y2="0">
            {stops.map((color, i) => (
              <Stop key={color} offset={i / (stops.length - 1)} stopColor={color} />
            ))}
          </LinearGradient>
        </Defs>
        <SvgText
          fill={`url(#${id})`}
          fontSize={FONT_SIZE}
          fontWeight={FONT_WEIGHT}
          fontFamily={FONT_FAMILY}
          x={0}
          y={FONT_SIZE}
        >
          {title}
        </SvgText>
      </Svg>
    </View>
  );
}

const Tab = createBottomTabNavigator();
const PLAN_SECTIONS = [
  { value: 'plan', label: 'Plan', component: PlanScreen },
  { value: 'homework', label: 'Homework', component: HomeworkScreen },
];

/** Focus & habits comes first; Progress (coverage, hours, tests, marks) sits behind it. */
const HABITS_SECTIONS = [
  { value: 'habits', label: 'Focus & habits', component: HabitsScreen },
  { value: 'progress', label: 'Progress', component: ProgressScreen },
];

function PlanPage(props) {
  return <SectionPage sections={PLAN_SECTIONS} label="Plan sections" {...props} />;
}

function HabitsPage(props) {
  return <SectionPage sections={HABITS_SECTIONS} label="Focus and habits sections" {...props} />;
}

/** Three tabs: Today = do it; Plan = schedule it; Focus & Habits = keep going and look back. */
const TABS = [
  { name: 'Today', component: TodayScreen, icon: 'today', title: () => 'Today' },
  { name: 'Plan', component: PlanPage, icon: 'plan', title: () => 'My Plan' },
  {
    name: 'Habits',
    label: 'Focus & Habits',
    component: HabitsPage,
    icon: 'habits',
    title: (route) => (route.params?.section === 'progress' ? 'My Progress' : 'Focus & Habits'),
  },
];

/** Tab icon that sits in a soft pill and hops up a little when its tab is chosen. */
function TabIcon({ name, color, focused }) {
  const { colors } = useTheme();
  const reduced = useReducedMotion();
  const [lift] = useState(() => new Animated.Value(focused ? 1 : 0));
  useEffect(() => {
    if (reduced) lift.setValue(focused ? 1 : 0);
    else Animated.spring(lift, { toValue: focused ? 1 : 0, useNativeDriver: nativeDriver, speed: 18, bounciness: 12 }).start();
  }, [focused, lift, reduced]);
  return (
    <Animated.View
      style={[
        styles.tabIcon,
        {
          backgroundColor: focused ? colors.tintSoft : 'transparent',
          transform: [{ translateY: lift.interpolate({ inputRange: [0, 1], outputRange: [0, -2] }) }, { scale: lift.interpolate({ inputRange: [0, 1], outputRange: [1, 1.08] }) }],
        },
      ]}
    >
      <Icon name={name} color={color} size={21} strokeWidth={focused ? 2.6 : 2} />
    </Animated.View>
  );
}

const renderAvatar = () => <HeaderAvatar />;

export function MainTabs() {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  // Loads the profile up front: it carries the names and colours of the student's subjects.
  useResource(resources.profile);
  return (
    <Tab.Navigator
      screenOptions={{
        headerRight: renderAvatar,
        headerTitleAlign: 'left',
        headerTitleStyle: { fontWeight: '800', fontSize: 22, color: colors.text },
        headerStyle: { backgroundColor: colors.background },
        headerShadowVisible: false,
        tabBarActiveTintColor: colors.tint,
        tabBarInactiveTintColor: colors.textTertiary,
        tabBarLabelStyle: styles.tabLabel,
        tabBarStyle: { backgroundColor: colors.card, borderTopColor: colors.separator, height: 66 + insets.bottom, paddingTop: 5, paddingBottom: insets.bottom + 5 },
        tabBarItemStyle: styles.tabItem,
      }}
    >
      {TABS.map((tab) => (
        <Tab.Screen
          key={tab.name}
          name={tab.name}
          component={tab.component}
          options={({ route }) => ({
            title: tab.title(route),
            headerTitle: () => <GradientTitle title={tab.title(route)} />,
            tabBarLabel: tab.label ?? tab.name,
            tabBarIcon: ({ color, focused }) => <TabIcon name={tab.icon} color={color} focused={focused} />,
            tabBarButtonTestID: `tab-${tab.name}`,
          })}
        />
      ))}
    </Tab.Navigator>
  );
}

const styles = StyleSheet.create({
  tabIcon: { width: 48, height: 25, borderRadius: 13, alignItems: 'center', justifyContent: 'center' },
  tabItem: { gap: 2 },
  tabLabel: { fontSize: 11.5, fontWeight: '700' },
});
