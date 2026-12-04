import 'dart:io';
import 'dart:ui' as ui;

import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:rembo/core/widgets/rembo_logo.dart';

import '../tool/preview_expense_chat.dart';

void main() {
  testWidgets(
    'browser preview follows a correction and keeps the active draft',
    (tester) async {
      tester.view.devicePixelRatio = 1;
      tester.view.physicalSize = const Size(414, 896);
      addTearDown(tester.view.reset);

      final app = (await tester.runAsync(() async {
        for (final (family, asset) in [
          ('Archivo', 'assets/fonts/archivo.ttf'),
          ('Instrument Sans', 'assets/fonts/instrumentsans.ttf'),
          ('JetBrains Mono', 'assets/fonts/jetbrainsmono.ttf'),
          ('MaterialIcons', 'fonts/MaterialIcons-Regular.otf'),
        ]) {
          await (FontLoader(family)..addFont(rootBundle.load(asset))).load();
        }
        return createExpenseChatPreview();
      }))!;
      addTearDown(app.state.dispose);
      const captureKey = ValueKey('chat-preview');
      await tester.pumpWidget(RepaintBoundary(key: captureKey, child: app));
      final brandMark = find.byKey(const ValueKey('chat-brand-mark'));
      await tester.runAsync(
        () => precacheImage(
          const AssetImage(RemboLogo.asset),
          tester.element(brandMark),
        ),
      );
      await tester.pumpAndSettle();
      final brandImage = find.descendant(
        of: brandMark,
        matching: find.byType(RawImage),
      );
      expect(tester.widget<RawImage>(brandImage).image, isNotNull);

      Future<void> capture(String path) async {
        if (path.isEmpty) return;
        final boundary = tester.renderObject<RenderRepaintBoundary>(
          find.byKey(captureKey),
        );
        await tester.runAsync(() async {
          final image = await boundary.toImage(pixelRatio: 2);
          final bytes = await image.toByteData(format: ui.ImageByteFormat.png);
          await File(path).writeAsBytes(bytes!.buffer.asUint8List());
          image.dispose();
        });
      }

      const welcome = String.fromEnvironment(
        'REMBO_PREVIEW_WELCOME_SCREENSHOT',
      );
      if (welcome.isNotEmpty) {
        await tester.runAsync(
          () => precacheImage(
            const AssetImage('assets/images/art_chat_welcome.webp'),
            tester.element(
              find.byKey(const ValueKey('rembo-chat-welcome-art')),
            ),
          ),
        );
        await tester.pumpAndSettle();
        await capture(welcome);
      }

      Future<void> send(String input) async {
        await tester.enterText(find.byType(TextField), input);
        await tester.pump();
        await tester.tap(find.byTooltip('Envoyer'));
        await tester.pumpAndSettle();
      }

      await send('Taxi, 50 DH');
      await send('En fait, 60 DH pour le client Atlas');
      expect(find.textContaining('Montant : 60,00 MAD'), findsOneWidget);
      expect(find.textContaining('Projet ou client : Atlas'), findsOneWidget);
      expect(find.text('Vérifier la dépense'), findsOneWidget);

      const screenshot = String.fromEnvironment('REMBO_PREVIEW_SCREENSHOT');
      await capture(screenshot);

      await send('Quel est le délai ?');
      expect(
        find.textContaining('Délai de déclaration : 60 jours'),
        findsOneWidget,
      );
      expect(find.text('Vérifier la dépense'), findsOneWidget);
    },
  );
}
