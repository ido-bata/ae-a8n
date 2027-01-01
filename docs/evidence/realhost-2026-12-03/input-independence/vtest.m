// Virtual-display GUI isolation probe.
// Creates an SLVirtualDisplay (private SkyLight SPI), places a logging
// NSWindow on it, and records every event the window actually receives.
// Usage: vtest [--stay]
#import <Foundation/Foundation.h>
#import <AppKit/AppKit.h>
#import <objc/runtime.h>
#import <objc/message.h>
#import <dlfcn.h>
#import <CoreGraphics/CoreGraphics.h>

typedef struct { float x, y; } SLPoint;
typedef struct { SLPoint red, green, blue, white; } SLChromaticities;
typedef struct { unsigned int w, h; } SLSize;
typedef struct { float w, h; } SLMM;

static FILE *evtlog;
static void logmsg(NSString *fmt, ...) {
  va_list ap; va_start(ap, fmt);
  NSString *s = [[NSString alloc] initWithFormat:fmt arguments:ap];
  va_end(ap);
  NSLog(@"%@", s);
  if (evtlog) { fprintf(evtlog, "%s %s\n", [[NSDate date] description].UTF8String, s.UTF8String); fflush(evtlog); }
}

@interface VWin : NSWindow
@end
@implementation VWin
- (void)mouseDown:(NSEvent *)e { logmsg(@"EVT mouseDown loc=%@ win=%@", NSStringFromPoint([e locationInWindow]), self.title); }
- (void)mouseUp:(NSEvent *)e   { logmsg(@"EVT mouseUp loc=%@", NSStringFromPoint([e locationInWindow])); }
- (void)mouseDragged:(NSEvent *)e { logmsg(@"EVT mouseDragged loc=%@", NSStringFromPoint([e locationInWindow])); }
- (void)mouseMoved:(NSEvent *)e { logmsg(@"EVT mouseMoved loc=%@", NSStringFromPoint([e locationInWindow])); }
- (void)keyDown:(NSEvent *)e   { logmsg(@"EVT keyDown chars=%@", e.characters); }
- (BOOL)acceptsFirstMouse:(NSEvent *)e { return YES; }
@end

@interface VDel : NSObject
@end
@implementation VDel
- (BOOL)respondsToSelector:(SEL)s { return YES; }
- (NSMethodSignature *)methodSignatureForSelector:(SEL)s {
  logmsg(@"DELEGATE sig %@", NSStringFromSelector(s));
  return [NSMethodSignature signatureWithObjCTypes:"v@:@@"];
}
- (void)forwardInvocation:(NSInvocation *)inv {
  logmsg(@"DELEGATE call %@", NSStringFromSelector(inv.selector));
}
@end

@interface VApp : NSApplication
@end
@implementation VApp
- (void)sendEvent:(NSEvent *)e {
  if (e.type == NSEventTypeLeftMouseDown || e.type == NSEventTypeKeyDown)
    logmsg(@"APP sendEvent type=%lu loc=%@ win=%@ key=%@", (unsigned long)e.type,
           NSStringFromPoint(e.locationInWindow), e.window.title ?: @"nil", e.characters ?: @"");
  [super sendEvent:e];
}
@end

static id makeDisplay(void) {
  dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/Versions/A/SkyLight", RTLD_NOW);
  NSError *err = nil;
  Class cfgCls = NSClassFromString(@"SLVirtualDisplayConfiguration");
  SEL cfgSel = NSSelectorFromString(@"initWithName:vendorID:productID:serialNumber:sizeInMillimeters:maximumSizeInPixels:chromaticities:error:");
  typedef id (*CfgInit)(id, SEL, NSString*, unsigned long long, unsigned long long, unsigned long long, SLMM, SLSize, SLChromaticities, NSError**);
  SLChromaticities ch = {{0.64f,0.33f},{0.30f,0.60f},{0.15f,0.06f},{0.3127f,0.3290f}};
  id cfgInst = ((id(*)(id,SEL))objc_msgSend)((id)cfgCls, @selector(alloc));
  id cfg = ((CfgInit)objc_msgSend)(cfgInst, cfgSel, @"vtest-virtual", 0x1234ULL, 0x5678ULL, 1ULL, (SLMM){508,286}, (SLSize){1920,1080}, ch, &err);
  if (!cfg) { logmsg(@"cfg FAIL %@", err); return nil; }

  Class modeCls = NSClassFromString(@"SLVirtualDisplayMode");
  SEL modeSel = NSSelectorFromString(@"initWithSizeInPixels:sizeInPoints:refreshRate:error:");
  typedef id (*ModeInit)(id, SEL, SLSize, SLSize, float, NSError**);
  id mode = ((ModeInit)objc_msgSend)((id)[modeCls alloc], modeSel, (SLSize){1920,1080}, (SLSize){1920,1080}, 60.0f, &err);

  Class setCls = NSClassFromString(@"SLVirtualDisplaySettings");
  SEL setSel = NSSelectorFromString(@"initWithNativeMode:preferredMode:optionalModes:rotations:error:");
  typedef id (*SetInit)(id, SEL, id, id, id, unsigned long long, NSError**);
  id settings = ((SetInit)objc_msgSend)((id)[setCls alloc], setSel, mode, mode, @[mode], 0ULL, &err);

  Class dispCls = NSClassFromString(@"SLVirtualDisplay");
  id disp = ((id(*)(id,SEL,id,NSError**))objc_msgSend)((id)[dispCls alloc],
           NSSelectorFromString(@"initWithConfiguration:error:"), cfg, &err);
  if (!disp) { logmsg(@"disp FAIL %@", err); return nil; }
  BOOL ok = ((BOOL(*)(id,SEL,id,NSError**))objc_msgSend)(disp,
             NSSelectorFromString(@"applySettings:error:"), settings, &err);
  CGDirectDisplayID did = ((CGDirectDisplayID(*)(id,SEL))objc_msgSend)(disp, NSSelectorFromString(@"displayID"));
  logmsg(@"display created id=%u apply=%d bounds=%@", did, ok,
         NSStringFromRect(NSRectFromCGRect(CGDisplayBounds(did))));
  return disp; // ARC keeps it alive via caller
}

int main(int argc, char **argv) {
  @autoreleasepool {
    evtlog = fopen("/tmp/vtest-events.log", "w");
    id disp = makeDisplay();
    if (!disp) return 1;

    [VApp sharedApplication];
    [NSApp setActivationPolicy:NSApplicationActivationPolicyRegular];

    // find the NSScreen matching our display's CG bounds
    uint32_t did = 0;
    // displayID via KVC-ish perform
    SEL idSel = NSSelectorFromString(@"displayID");
    did = ((CGDirectDisplayID(*)(id,SEL))objc_msgSend)(disp, idSel);
    CGRect cb = CGDisplayBounds(did);
    NSScreen *target = nil;
    for (NSScreen *s in [NSScreen screens]) {
      // CG bounds are top-left origin; compare via CGDisplayBounds of screen's displayID
      CGDirectDisplayID sid = (CGDirectDisplayID)[s.deviceDescription[@"NSScreenNumber"] unsignedIntValue];
      CGRect sb = CGDisplayBounds(sid);
      if (CGRectEqualToRect(sb, cb)) { target = s; break; }
    }
    if (!target) { logmsg(@"no NSScreen for display %u", did); return 1; }
    logmsg(@"target screen frame=%@", NSStringFromRect(target.frame));

    VWin *win = [[VWin alloc] initWithContentRect:NSMakeRect(0,0,500,400)
        styleMask:NSWindowStyleMaskTitled|NSWindowStyleMaskClosable|NSWindowStyleMaskResizable
        backing:NSBackingStoreBuffered defer:NO];
    win.title = @"VTEST";
    NSRect want = NSMakeRect(target.frame.origin.x + 600, target.frame.origin.y + 300, 500, 400);
    [win setFrame:want display:NO];
    [win orderFrontRegardless];
    logmsg(@"window frame=%@ number=%lu", NSStringFromRect(win.frame), (unsigned long)win.windowNumber);

    // second window on the main display for channel sanity checks
    NSScreen *main = [NSScreen mainScreen];
    VWin *mwin = [[VWin alloc] initWithContentRect:NSMakeRect(0,0,400,300)
        styleMask:NSWindowStyleMaskTitled|NSWindowStyleMaskClosable
        backing:NSBackingStoreBuffered defer:NO];
    mwin.title = @"VTEST-MAIN";
    [mwin setFrame:NSMakeRect(main.visibleFrame.origin.x + 80, main.visibleFrame.origin.y + 80, 400, 300) display:NO];
    [mwin orderFrontRegardless];
    logmsg(@"main window frame=%@ number=%lu", NSStringFromRect(mwin.frame), (unsigned long)mwin.windowNumber);

    // activation probe: activate once so window server fully registers it
    [NSApp activateIgnoringOtherApps:YES];
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(1.0*NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
      logmsg(@"ready pid=%d win=%lu frame=%@", getpid(), (unsigned long)win.windowNumber, NSStringFromRect(win.frame));
    });
    [NSApp run];
  }
  return 0;
}
