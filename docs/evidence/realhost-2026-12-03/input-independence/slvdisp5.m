#import <Foundation/Foundation.h>
#import <objc/runtime.h>
#import <objc/message.h>
#import <dlfcn.h>
#import <CoreGraphics/CoreGraphics.h>

typedef struct { float x, y; } SLPoint;
typedef struct { SLPoint red, green, blue, white; } SLChromaticities;
typedef struct { unsigned int w, h; } SLSize;
typedef struct { float w, h; } SLMM;

static id msg(id obj, SEL sel, ...) {
  va_list ap; va_start(ap, sel);
  // too complex; use direct casts below
  va_end(ap); return nil;
}

int main() {
  @autoreleasepool {
    dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/Versions/A/SkyLight", RTLD_NOW);
    NSError *err = nil;
    Class cfgCls = NSClassFromString(@"SLVirtualDisplayConfiguration");
    SEL cfgSel = NSSelectorFromString(@"initWithName:vendorID:productID:serialNumber:sizeInMillimeters:maximumSizeInPixels:chromaticities:error:");
    typedef id (*CfgInit)(id, SEL, NSString*, unsigned long long, unsigned long long, unsigned long long, SLMM, SLSize, SLChromaticities, NSError**);
    SLChromaticities ch = {{0.64f,0.33f},{0.30f,0.60f},{0.15f,0.06f},{0.3127f,0.3290f}};
    id cfgInst = ((id(*)(id,SEL))objc_msgSend)((id)cfgCls, @selector(alloc));
    id cfg = ((CfgInit)objc_msgSend)(cfgInst, cfgSel, @"ae-a8n-virtual", 0x1234ULL, 0x5678ULL, 1ULL, (SLMM){508,286}, (SLSize){1920,1080}, ch, &err);
    NSLog(@"cfg=%@ err=%@", cfg, err);
    if (!cfg) return 1;

    Class modeCls = NSClassFromString(@"SLVirtualDisplayMode");
    SEL modeSel = NSSelectorFromString(@"initWithSizeInPixels:sizeInPoints:refreshRate:error:");
    typedef id (*ModeInit)(id, SEL, SLSize, SLSize, float, NSError**);
    id modeInst = ((id(*)(id,SEL))objc_msgSend)((id)modeCls, @selector(alloc));
    id mode = ((ModeInit)objc_msgSend)(modeInst, modeSel, (SLSize){1920,1080}, (SLSize){1920,1080}, 60.0f, &err);
    NSLog(@"mode=%@ err=%@", mode, err);
    if (!mode) return 1;

    Class setCls = NSClassFromString(@"SLVirtualDisplaySettings");
    SEL setSel = NSSelectorFromString(@"initWithNativeMode:preferredMode:optionalModes:rotations:error:");
    typedef id (*SetInit)(id, SEL, id, id, id, unsigned long long, NSError**);
    id setInst = ((id(*)(id,SEL))objc_msgSend)((id)setCls, @selector(alloc));
    id settings = ((SetInit)objc_msgSend)(setInst, setSel, mode, mode, @[mode], 0ULL, &err);
    NSLog(@"settings=%@ err=%@", settings, err);
    if (!settings) return 1;

    Class dispCls = NSClassFromString(@"SLVirtualDisplay");
    SEL dSel = NSSelectorFromString(@"initWithConfiguration:error:");
    typedef id (*DispInit)(id, SEL, id, NSError**);
    id dispInst = ((id(*)(id,SEL))objc_msgSend)((id)dispCls, @selector(alloc));
    id disp = ((DispInit)objc_msgSend)(dispInst, dSel, cfg, &err);
    NSLog(@"disp=%@ err=%@", disp, err);
    if (!disp) return 1;

    SEL aSel = NSSelectorFromString(@"applySettings:error:");
    typedef BOOL (*ApplyFn)(id, SEL, id, NSError**);
    BOOL ok = ((ApplyFn)objc_msgSend)(disp, aSel, settings, &err);
    NSLog(@"apply=%d err=%@", ok, err);

    CGDirectDisplayID did = 0;
    SEL idSel = NSSelectorFromString(@"displayID");
    typedef CGDirectDisplayID (*IdFn)(id, SEL);
    did = ((IdFn)objc_msgSend)(disp, idSel);
    NSLog(@"displayID=%u", did);

    uint32_t count = 0;
    CGGetOnlineDisplayList(0, NULL, &count);
    CGDirectDisplayID ids[16];
    CGGetOnlineDisplayList(count > 16 ? 16 : count, ids, &count);
    NSMutableArray *a = [NSMutableArray array];
    for (uint32_t i=0;i<count;i++) [a addObject:@(ids[i])];
    NSLog(@"online=%@", a);

    CGRect vb = CGDisplayBounds(did);
    NSLog(@"vdBounds=%@ active=%d online=%d builtin=%d", NSStringFromRect(NSRectFromCGRect(vb)), CGDisplayIsActive(did), CGDisplayIsOnline(did), CGDisplayIsBuiltin(did));
    NSLog(@"mirror=%u", CGDisplayMirrorsDisplay(1));
    [[NSRunLoop currentRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:600]];
    NSLog(@"after30s online recheck");
    count = 0; CGGetOnlineDisplayList(0, NULL, &count);
    CGGetOnlineDisplayList(count > 16 ? 16 : count, ids, &count);
    [a removeAllObjects];
    for (uint32_t i=0;i<count;i++) [a addObject:@(ids[i])];
    NSLog(@"online=%@", a);
    // keep alive briefly so display doesn't die
    sleep(5);
  }
  return 0;
}
