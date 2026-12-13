/*
 * This program source code file is part of KiCad Web GUI (GPLv3+).
 *
 * Shared C++20 UserProfile v1 <-> KiCad 10 Settings & Live Frame bridge helpers
 * for KiCad WebAssembly editors (PCB_EDIT_FRAME, FOOTPRINT_EDIT_FRAME,
 * SCH_EDIT_FRAME, SYMBOL_EDIT_FRAME).
 *
 * Licensed under the GNU General Public License version 3 or later.
 */

#ifndef KICAD_WEB_PROFILE_H
#define KICAD_WEB_PROFILE_H

#include <algorithm>
#include <cmath>
#include <iomanip>
#include <sstream>
#include <string>
#include <vector>

#include <nlohmann/json.hpp>
#include <wx/string.h>

#include <base_units.h>
#include <class_draw_panel_gal.h>
#include <eda_draw_frame.h>
#include <eda_units.h>
#include <frame_type.h>
#include <gal/definitions.h>
#include <gal/gal_display_options.h>
#include <gal/graphics_abstraction_layer.h>
#include <gal_display_options_common.h>
#include <pgm_base.h>
#include <project.h>
#include <project/project_local_settings.h>
#include <settings/app_settings.h>
#include <settings/color_settings.h>
#include <settings/common_settings.h>
#include <settings/grid_settings.h>
#include <settings/settings_manager.h>
#include <view/view.h>
#include <view/view_controls.h>

#ifdef KICAD_WEB_ENABLE_PCB
#include <board.h>
#include <board_design_settings.h>
#include <footprint_edit_frame.h>
#include <footprint_editor_settings.h>
#include <netinfo.h>
#include <pcb_base_edit_frame.h>
#include <pcb_draw_panel_gal.h>
#include <pcb_edit_frame.h>
#include <pcb_painter.h>
#include <pcbnew_settings.h>
#include <router/pns_routing_settings.h>
#endif // KICAD_WEB_ENABLE_PCB

#ifdef KICAD_WEB_ENABLE_SCH
#include <eeschema_settings.h>
#include <sch_base_frame.h>
#include <sch_draw_panel.h>
#include <sch_edit_frame.h>
#include <sch_render_settings.h>
#include <symbol_editor/symbol_editor_settings.h>
#endif // KICAD_WEB_ENABLE_SCH

namespace kicad_web_profile
{

using json = nlohmann::json;

inline std::string ToUtf8( const wxString& aStr )
{
    const wxScopedCharBuffer buf = aStr.ToUTF8();
    return buf ? std::string( buf.data(), buf.length() ) : std::string();
}

inline double Round4( double aVal )
{
    return std::round( aVal * 10000.0 ) / 10000.0;
}

inline std::string FormatMmGridValue( double aMm )
{
    std::ostringstream oss;
    oss << std::fixed << std::setprecision( 4 ) << aMm;
    std::string num = oss.str();

    const size_t dot = num.find( '.' );
    if( dot != std::string::npos )
    {
        while( num.size() > dot + 1 && num.back() == '0' )
            num.pop_back();
        if( num.back() == '.' )
            num.pop_back();
    }

    return num + " mm";
}

inline std::string ResolveEditorKey( const EDA_DRAW_FRAME* aFrame )
{
    if( !aFrame )
        return "";

    switch( aFrame->GetFrameType() )
    {
    case FRAME_PCB_EDITOR:        return "pcb";
    case FRAME_FOOTPRINT_EDITOR:  return "fp";
    case FRAME_SCH:               return "sch";
    case FRAME_SCH_SYMBOL_EDITOR: return "sym";
    default:                      return "";
    }
}

inline APP_SETTINGS_BASE* ResolveAppSettings( EDA_DRAW_FRAME* aFrame )
{
    if( !aFrame )
        return nullptr;

    SETTINGS_MANAGER* mgr = aFrame->GetSettingsManager();

#ifdef KICAD_WEB_ENABLE_PCB
    if( aFrame->IsType( FRAME_PCB_EDITOR ) )
    {
        if( mgr )
        {
            if( PCBNEW_SETTINGS* s = mgr->GetAppSettings<PCBNEW_SETTINGS>( "pcbnew" ) )
                return s;
        }
        return static_cast<PCBNEW_SETTINGS*>( aFrame->config() );
    }
    if( aFrame->IsType( FRAME_FOOTPRINT_EDITOR ) )
    {
        if( mgr )
        {
            if( FOOTPRINT_EDITOR_SETTINGS* s = mgr->GetAppSettings<FOOTPRINT_EDITOR_SETTINGS>( "fpedit" ) )
                return s;
        }
        return static_cast<FOOTPRINT_EDITOR_SETTINGS*>( aFrame->config() );
    }
#endif // KICAD_WEB_ENABLE_PCB

#ifdef KICAD_WEB_ENABLE_SCH
    if( aFrame->IsType( FRAME_SCH ) )
    {
        if( mgr )
        {
            if( EESCHEMA_SETTINGS* s = mgr->GetAppSettings<EESCHEMA_SETTINGS>( "eeschema" ) )
                return s;
        }
        return static_cast<EESCHEMA_SETTINGS*>( aFrame->config() );
    }
    if( aFrame->IsType( FRAME_SCH_SYMBOL_EDITOR ) )
    {
        if( mgr )
        {
            if( SYMBOL_EDITOR_SETTINGS* s = mgr->GetAppSettings<SYMBOL_EDITOR_SETTINGS>( "symbol_editor" ) )
                return s;
        }
        return static_cast<SYMBOL_EDITOR_SETTINGS*>( aFrame->config() );
    }
#endif // KICAD_WEB_ENABLE_SCH

    return aFrame->config();
}

inline std::string GridStyleToString( KIGFX::GRID_STYLE aStyle )
{
    switch( aStyle )
    {
    case KIGFX::GRID_STYLE::LINES:       return "lines";
    case KIGFX::GRID_STYLE::SMALL_CROSS: return "small_crosses";
    case KIGFX::GRID_STYLE::DOTS:
    default:                             return "dots";
    }
}

inline int ParseGridStyleInt( const std::string& aStyle )
{
    if( aStyle == "lines" )
        return static_cast<int>( KIGFX::GRID_STYLE::LINES );
    if( aStyle == "small_crosses" )
        return static_cast<int>( KIGFX::GRID_STYLE::SMALL_CROSS );
    return static_cast<int>( KIGFX::GRID_STYLE::DOTS );
}

inline int ParseCursorModeInt( const std::string& aCursor )
{
    if( aCursor == "full_cross" )
        return static_cast<int>( KIGFX::CROSS_HAIR_MODE::FULLSCREEN_CROSS );
    return static_cast<int>( KIGFX::CROSS_HAIR_MODE::SMALL_CROSS );
}

inline bool ParseUnitsString( const std::string& aUnits, EDA_UNITS& aOut )
{
    if( aUnits == "mm" )
    {
        aOut = EDA_UNITS::MM;
        return true;
    }
    if( aUnits == "mil" )
    {
        aOut = EDA_UNITS::MILS;
        return true;
    }
    if( aUnits == "in" )
    {
        aOut = EDA_UNITS::INCH;
        return true;
    }
    return false;
}

#ifdef KICAD_WEB_ENABLE_PCB
inline MAGNETIC_OPTIONS ParseMagneticOption( const std::string& aOpt, MAGNETIC_OPTIONS aFallback )
{
    if( aOpt == "off" )
        return MAGNETIC_OPTIONS::NO_EFFECT;
    if( aOpt == "routing" )
        return MAGNETIC_OPTIONS::CAPTURE_CURSOR_IN_TRACK_TOOL;
    if( aOpt == "always" )
        return MAGNETIC_OPTIONS::CAPTURE_ALWAYS;
    return aFallback;
}

inline TRACK_CLEARANCE_MODE ParseTrackClearanceMode( const std::string& aOpt, TRACK_CLEARANCE_MODE aFallback )
{
    if( aOpt == "off" )
        return TRACK_CLEARANCE_MODE::DO_NOT_SHOW_CLEARANCE;
    if( aOpt == "routing" )
        return TRACK_CLEARANCE_MODE::SHOW_WITH_VIA_WHILE_ROUTING;
    if( aOpt == "always" )
        return TRACK_CLEARANCE_MODE::SHOW_WITH_VIA_ALWAYS;
    return aFallback;
}

inline int ParsePnsRoutingMode( const std::string& aMode, int aFallback )
{
    if( aMode == "highlight" )
        return static_cast<int>( PNS::RM_MarkObstacles );
    if( aMode == "shove" )
        return static_cast<int>( PNS::RM_Shove );
    if( aMode == "walkaround" )
        return static_cast<int>( PNS::RM_Walkaround );
    return aFallback;
}
#endif // KICAD_WEB_ENABLE_PCB

inline std::string SerializeExtendedGridState( EDA_DRAW_FRAME* aFrame, double aIuPerMm )
{
    bool        visible = true;
    double      stepMm = 0.5;
    std::string style = "dots";
    double      minSpacingPx = 10.0;
    bool        overridesEnabled = false;

    if( aFrame )
    {
        visible = aFrame->IsGridVisible();
        overridesEnabled = aFrame->IsGridOverridden();

        const KIGFX::GAL_DISPLAY_OPTIONS& galOpts = aFrame->GetGalDisplayOptions();
        style = GridStyleToString( galOpts.m_gridStyle );
        if( std::isfinite( galOpts.m_gridMinSpacing ) && galOpts.m_gridMinSpacing > 0.0 )
            minSpacingPx = Round4( galOpts.m_gridMinSpacing );

        if( auto* canvas = aFrame->GetCanvas() )
        {
            if( auto* gal = canvas->GetGAL() )
            {
                const VECTOR2D sz = gal->GetGridSize();
                if( sz.x > 0.0 && aIuPerMm > 0.0 )
                    stepMm = Round4( sz.x / aIuPerMm );
            }
        }
    }

    return json{
        { "visible", visible },
        { "stepMm", stepMm },
        { "style", style },
        { "minSpacingPx", minSpacingPx },
        { "overridesEnabled", overridesEnabled },
    }.dump();
}

inline bool ApplyUserProfile( EDA_DRAW_FRAME* aFrame, const std::string& aProfileJson, double aIuPerMm )
{
    if( !aFrame || aIuPerMm <= 0.0 )
        return false;

    const json profile = json::parse( aProfileJson, nullptr, /*allow_exceptions*/ false );
    if( profile.is_discarded() || !profile.is_object() )
        return false;

    const std::string editorKey = ResolveEditorKey( aFrame );
    APP_SETTINGS_BASE* appCfg = ResolveAppSettings( aFrame );
    WINDOW_SETTINGS*   winCfg = appCfg ? aFrame->GetWindowSettings( appCfg ) : nullptr;
    EDA_DRAW_PANEL_GAL* canvas = aFrame->GetCanvas();

    bool   gridVisible = aFrame->IsGridVisible();
    double stepMm = -1.0;
    int    styleInt = winCfg ? winCfg->grid.style : static_cast<int>( aFrame->GetGalDisplayOptions().m_gridStyle );
    double minSpacingPx = winCfg ? winCfg->grid.min_spacing : aFrame->GetGalDisplayOptions().m_gridMinSpacing;
    bool   overridesEnabled = aFrame->IsGridOverridden();
    int    cursorInt = winCfg ? static_cast<int>( winCfg->cursor.cross_hair_mode )
                              : static_cast<int>( aFrame->GetGalDisplayOptions().GetCursorMode() );

    const json* edCfgPtr = nullptr;
    if( !editorKey.empty() && profile.contains( "editors" ) && profile["editors"].is_object() )
    {
        const json& editors = profile["editors"];
        if( editors.contains( editorKey ) && editors[editorKey].is_object() )
            edCfgPtr = &editors[editorKey];
    }

    if( edCfgPtr )
    {
        const json& edCfg = *edCfgPtr;

        if( edCfg.contains( "units" ) && edCfg["units"].is_string() )
        {
            EDA_UNITS units = EDA_UNITS::MM;
            if( ParseUnitsString( edCfg["units"].get<std::string>(), units ) )
            {
                if( appCfg )
                    appCfg->m_System.units = static_cast<int>( units );
                if( aFrame->GetUserUnits() != units )
                    aFrame->ChangeUserUnits( units );
            }
        }

        if( edCfg.contains( "cursorStyle" ) && edCfg["cursorStyle"].is_string() )
            cursorInt = ParseCursorModeInt( edCfg["cursorStyle"].get<std::string>() );

        if( edCfg.contains( "grid" ) && edCfg["grid"].is_object() )
        {
            const json& gridCfg = edCfg["grid"];

            if( gridCfg.contains( "visible" ) && gridCfg["visible"].is_boolean() )
                gridVisible = gridCfg["visible"].get<bool>();

            if( gridCfg.contains( "stepMm" ) && gridCfg["stepMm"].is_number() )
            {
                const double s = gridCfg["stepMm"].get<double>();
                if( std::isfinite( s ) && s > 0.0 )
                    stepMm = std::clamp( s, 0.001, 254.0 );
            }

            if( gridCfg.contains( "style" ) && gridCfg["style"].is_string() )
                styleInt = ParseGridStyleInt( gridCfg["style"].get<std::string>() );

            if( gridCfg.contains( "minSpacingPx" ) && gridCfg["minSpacingPx"].is_number() )
            {
                const double ms = gridCfg["minSpacingPx"].get<double>();
                if( std::isfinite( ms ) )
                    minSpacingPx = std::clamp( ms, 2.0, 200.0 );
            }

            if( gridCfg.contains( "overridesEnabled" ) && gridCfg["overridesEnabled"].is_boolean() )
                overridesEnabled = gridCfg["overridesEnabled"].get<bool>();

            if( winCfg && gridCfg.contains( "presetsMm" ) && gridCfg["presetsMm"].is_array() )
            {
                std::vector<GRID> newGrids;
                for( const json& item : gridCfg["presetsMm"] )
                {
                    if( !item.is_number() )
                        continue;
                    const double mm = item.get<double>();
                    if( !std::isfinite( mm ) || mm <= 0.0 )
                        continue;
                    const wxString label = wxString::FromUTF8( FormatMmGridValue( mm ) );
                    GRID g;
                    g.name = label;
                    g.x = label;
                    g.y = label;
                    newGrids.push_back( std::move( g ) );
                }
                if( !newGrids.empty() )
                {
                    winCfg->grid.grids = std::move( newGrids );
                    if( stepMm > 0.0 )
                    {
                        int bestIdx = 0;
                        double bestDiff = 1e9;
                        const size_t n = gridCfg["presetsMm"].size();
                        size_t gIdx = 0;
                        for( size_t i = 0; i < n && gIdx < winCfg->grid.grids.size(); ++i )
                        {
                            if( !gridCfg["presetsMm"][i].is_number() )
                                continue;
                            const double mm = gridCfg["presetsMm"][i].get<double>();
                            if( !std::isfinite( mm ) || mm <= 0.0 )
                                continue;
                            const double diff = std::abs( mm - stepMm );
                            if( diff < bestDiff )
                            {
                                bestDiff = diff;
                                bestIdx = static_cast<int>( gIdx );
                            }
                            ++gIdx;
                        }
                        winCfg->grid.last_size_idx = bestIdx;
                    }
                    else if( winCfg->grid.last_size_idx >= static_cast<int>( winCfg->grid.grids.size() ) )
                    {
                        winCfg->grid.last_size_idx = static_cast<int>( winCfg->grid.grids.size() ) - 1;
                    }
                }
            }
        }
    }

    if( winCfg )
    {
        winCfg->grid.show = gridVisible;
        winCfg->grid.style = styleInt;
        winCfg->grid.min_spacing = minSpacingPx;
        winCfg->grid.overrides_enabled = overridesEnabled;
        winCfg->cursor.cross_hair_mode = static_cast<KIGFX::CROSS_HAIR_MODE>( cursorInt );
    }

    aFrame->SetGridVisibility( gridVisible );
    aFrame->SetGridOverrides( overridesEnabled );

    GAL_DISPLAY_OPTIONS_IMPL& galOpts = aFrame->GetGalDisplayOptions();
    galOpts.m_gridStyle = static_cast<KIGFX::GRID_STYLE>( styleInt );
    galOpts.m_gridMinSpacing = minSpacingPx;
    galOpts.SetCursorMode( static_cast<KIGFX::CROSS_HAIR_MODE>( cursorInt ) );
    if( winCfg )
        galOpts.WriteConfig( *winCfg );
    galOpts.NotifyChanged();

    COMMON_SETTINGS* common = Pgm().GetCommonSettings();
    if( common )
    {
        if( profile.contains( "input" ) && profile["input"].is_object() )
        {
            const json& inp = profile["input"];
            if( inp.contains( "centerOnZoom" ) && inp["centerOnZoom"].is_boolean() )
                common->m_Input.center_on_zoom = inp["centerOnZoom"].get<bool>();
            if( inp.contains( "zoomAcceleration" ) && inp["zoomAcceleration"].is_boolean() )
                common->m_Input.zoom_acceleration = inp["zoomAcceleration"].get<bool>();
            if( inp.contains( "reverseScrollZoom" ) && inp["reverseScrollZoom"].is_boolean() )
                common->m_Input.reverse_scroll_zoom = inp["reverseScrollZoom"].get<bool>();
            if( inp.contains( "autoPan" ) && inp["autoPan"].is_boolean() )
                common->m_Input.auto_pan = inp["autoPan"].get<bool>();
            if( inp.contains( "horizontalPan" ) && inp["horizontalPan"].is_boolean() )
                common->m_Input.horizontal_pan = inp["horizontalPan"].get<bool>();
            if( inp.contains( "reverseScrollPanH" ) && inp["reverseScrollPanH"].is_boolean() )
                common->m_Input.reverse_scroll_pan_h = inp["reverseScrollPanH"].get<bool>();
        }

        if( profile.contains( "appearance" ) && profile["appearance"].is_object() )
        {
            const json& app = profile["appearance"];
            if( app.contains( "hicontrastDimmingFactor" ) && app["hicontrastDimmingFactor"].is_number() )
            {
                const double dim = app["hicontrastDimmingFactor"].get<double>();
                if( std::isfinite( dim ) )
                    common->m_Appearance.hicontrast_dimming_factor = std::clamp( dim, 0.05, 0.95 );
            }
        }
    }

    if( appCfg && profile.contains( "appearance" ) && profile["appearance"].is_object() )
    {
        const json& app = profile["appearance"];
        if( app.contains( "colorTheme" ) && app["colorTheme"].is_string() )
        {
            const std::string theme = app["colorTheme"].get<std::string>();
            if( !theme.empty() )
                appCfg->m_ColorTheme = wxString::FromUTF8( theme.c_str(), theme.size() );
        }
    }

#ifdef KICAD_WEB_ENABLE_PCB
    if( aFrame->IsType( FRAME_PCB_EDITOR ) || aFrame->IsType( FRAME_FOOTPRINT_EDITOR ) )
    {
        PCB_BASE_EDIT_FRAME* pcbFrame = static_cast<PCB_BASE_EDIT_FRAME*>( aFrame );

        if( aFrame->IsType( FRAME_PCB_EDITOR ) )
        {
            PCBNEW_SETTINGS* pcbCfg = static_cast<PCBNEW_SETTINGS*>( appCfg );
            if( pcbCfg )
            {
                if( edCfgPtr )
                {
                    const json& edCfg = *edCfgPtr;
                    if( edCfg.contains( "trackFill" ) && edCfg["trackFill"].is_boolean() )
                        pcbCfg->m_Display.m_DisplayPcbTrackFill = edCfg["trackFill"].get<bool>();
                    if( edCfg.contains( "viaFill" ) && edCfg["viaFill"].is_boolean() )
                        pcbCfg->m_Display.m_DisplayViaFill = edCfg["viaFill"].get<bool>();
                    if( edCfg.contains( "padFill" ) && edCfg["padFill"].is_boolean() )
                        pcbCfg->m_ViewersDisplay.m_DisplayPadFill = edCfg["padFill"].get<bool>();
                    if( edCfg.contains( "padNumbers" ) && edCfg["padNumbers"].is_boolean() )
                        pcbCfg->m_ViewersDisplay.m_DisplayPadNumbers = edCfg["padNumbers"].get<bool>();
                    if( edCfg.contains( "padClearance" ) && edCfg["padClearance"].is_boolean() )
                        pcbCfg->m_Display.m_PadClearance = edCfg["padClearance"].get<bool>();
                    if( edCfg.contains( "ratsnestGlobal" ) && edCfg["ratsnestGlobal"].is_boolean() )
                        pcbCfg->m_Display.m_ShowGlobalRatsnest = edCfg["ratsnestGlobal"].get<bool>();
                    if( edCfg.contains( "ratsnestFootprint" ) && edCfg["ratsnestFootprint"].is_boolean() )
                        pcbCfg->m_Display.m_ShowModuleRatsnest = edCfg["ratsnestFootprint"].get<bool>();
                    if( edCfg.contains( "showPageBorders" ) && edCfg["showPageBorders"].is_boolean() )
                        pcbCfg->m_ShowPageLimits = edCfg["showPageBorders"].get<bool>();
                }

                if( profile.contains( "routing" ) && profile["routing"].is_object() )
                {
                    const json& routing = profile["routing"];
                    if( routing.contains( "magneticPads" ) && routing["magneticPads"].is_string() )
                    {
                        pcbCfg->m_MagneticItems.pads = ParseMagneticOption(
                            routing["magneticPads"].get<std::string>(), pcbCfg->m_MagneticItems.pads );
                    }
                    if( routing.contains( "magneticTracks" ) && routing["magneticTracks"].is_string() )
                    {
                        pcbCfg->m_MagneticItems.tracks = ParseMagneticOption(
                            routing["magneticTracks"].get<std::string>(), pcbCfg->m_MagneticItems.tracks );
                    }
                    if( routing.contains( "showClearance" ) && routing["showClearance"].is_string() )
                    {
                        pcbCfg->m_Display.m_TrackClearance = ParseTrackClearanceMode(
                            routing["showClearance"].get<std::string>(), pcbCfg->m_Display.m_TrackClearance );
                    }
                    if( routing.contains( "mode" ) && routing["mode"].is_string() )
                    {
                        const int curMode = pcbCfg->m_PnsSettings
                            ? static_cast<int>( pcbCfg->m_PnsSettings->Mode() )
                            : static_cast<int>( PNS::RM_Walkaround );
                        const int modeInt = ParsePnsRoutingMode( routing["mode"].get<std::string>(), curMode );
                        pcbCfg->Set<int>( "tools.pns.mode", modeInt );
                        if( pcbCfg->m_PnsSettings )
                            pcbCfg->m_PnsSettings->SetMode( static_cast<PNS::PNS_MODE>( modeInt ) );
                    }
                }
            }

            if( BOARD* board = pcbFrame->GetBoard() )
            {
                if( edCfgPtr && edCfgPtr->contains( "ratsnestGlobal" ) && ( *edCfgPtr )["ratsnestGlobal"].is_boolean() )
                {
                    const bool rg = ( *edCfgPtr )["ratsnestGlobal"].get<bool>();
                    board->SetElementVisibility( LAYER_RATSNEST, rg );
                    pcbFrame->SetObjectVisible( LAYER_RATSNEST, rg );
                    if( PCB_DRAW_PANEL_GAL* pcbCanvas = pcbFrame->GetCanvas() )
                        pcbCanvas->RedrawRatsnest();
                }
            }
        }
        else if( aFrame->IsType( FRAME_FOOTPRINT_EDITOR ) )
        {
            FOOTPRINT_EDITOR_SETTINGS* fpCfg = static_cast<FOOTPRINT_EDITOR_SETTINGS*>( appCfg );
            if( fpCfg )
            {
                if( edCfgPtr )
                {
                    const json& edCfg = *edCfgPtr;
                    if( edCfg.contains( "padFill" ) && edCfg["padFill"].is_boolean() )
                        fpCfg->m_ViewersDisplay.m_DisplayPadFill = edCfg["padFill"].get<bool>();
                    if( edCfg.contains( "padNumbers" ) && edCfg["padNumbers"].is_boolean() )
                        fpCfg->m_ViewersDisplay.m_DisplayPadNumbers = edCfg["padNumbers"].get<bool>();
                }
                if( profile.contains( "routing" ) && profile["routing"].is_object() )
                {
                    const json& routing = profile["routing"];
                    if( routing.contains( "magneticPads" ) && routing["magneticPads"].is_string() )
                    {
                        fpCfg->m_MagneticItems.pads = ParseMagneticOption(
                            routing["magneticPads"].get<std::string>(), fpCfg->m_MagneticItems.pads );
                    }
                }
            }
        }

        if( pcbFrame->GetBoard() && canvas && canvas->GetView() )
        {
            PCB_DISPLAY_OPTIONS opts = pcbFrame->GetDisplayOptions();
            pcbFrame->SetDisplayOptions( opts, true );
        }
    }
#endif // KICAD_WEB_ENABLE_PCB

#ifdef KICAD_WEB_ENABLE_SCH
    if( aFrame->IsType( FRAME_SCH ) || aFrame->IsType( FRAME_SCH_SYMBOL_EDITOR ) )
    {
        SCH_BASE_FRAME* schFrame = static_cast<SCH_BASE_FRAME*>( aFrame );
        SCH_RENDER_SETTINGS* rs = schFrame->GetRenderSettings();

        if( aFrame->IsType( FRAME_SCH ) )
        {
            EESCHEMA_SETTINGS* schCfg = static_cast<EESCHEMA_SETTINGS*>( appCfg );
            if( schCfg && edCfgPtr )
            {
                const json& edCfg = *edCfgPtr;
                if( edCfg.contains( "showHiddenPins" ) && edCfg["showHiddenPins"].is_boolean() )
                    schCfg->m_Appearance.show_hidden_pins = edCfg["showHiddenPins"].get<bool>();
                if( edCfg.contains( "showHiddenFields" ) && edCfg["showHiddenFields"].is_boolean() )
                    schCfg->m_Appearance.show_hidden_fields = edCfg["showHiddenFields"].get<bool>();
                if( edCfg.contains( "showDirectiveLabels" ) && edCfg["showDirectiveLabels"].is_boolean() )
                    schCfg->m_Appearance.show_directive_labels = edCfg["showDirectiveLabels"].get<bool>();
                if( edCfg.contains( "showErcErrors" ) && edCfg["showErcErrors"].is_boolean() )
                    schCfg->m_Appearance.show_erc_errors = edCfg["showErcErrors"].get<bool>();
                if( edCfg.contains( "showErcWarnings" ) && edCfg["showErcWarnings"].is_boolean() )
                    schCfg->m_Appearance.show_erc_warnings = edCfg["showErcWarnings"].get<bool>();
                if( edCfg.contains( "showErcExclusions" ) && edCfg["showErcExclusions"].is_boolean() )
                    schCfg->m_Appearance.show_erc_exclusions = edCfg["showErcExclusions"].get<bool>();

                if( rs )
                {
                    rs->m_ShowHiddenPins = schCfg->m_Appearance.show_hidden_pins;
                    rs->m_ShowHiddenFields = schCfg->m_Appearance.show_hidden_fields;
                }
            }
        }
        else if( aFrame->IsType( FRAME_SCH_SYMBOL_EDITOR ) )
        {
            SYMBOL_EDITOR_SETTINGS* symCfg = static_cast<SYMBOL_EDITOR_SETTINGS*>( appCfg );
            if( symCfg && edCfgPtr )
            {
                const json& edCfg = *edCfgPtr;
                if( edCfg.contains( "showPinElectricalType" ) && edCfg["showPinElectricalType"].is_boolean() )
                    symCfg->m_ShowPinElectricalType = edCfg["showPinElectricalType"].get<bool>();
                if( edCfg.contains( "showHiddenPins" ) && edCfg["showHiddenPins"].is_boolean() )
                    symCfg->m_ShowHiddenPins = edCfg["showHiddenPins"].get<bool>();
                if( edCfg.contains( "showHiddenFields" ) && edCfg["showHiddenFields"].is_boolean() )
                    symCfg->m_ShowHiddenFields = edCfg["showHiddenFields"].get<bool>();

                if( rs )
                {
                    rs->m_ShowPinsElectricalType = symCfg->m_ShowPinElectricalType;
                    rs->m_ShowHiddenPins = symCfg->m_ShowHiddenPins;
                    rs->m_ShowHiddenFields = symCfg->m_ShowHiddenFields;
                }
            }
        }
    }
#endif // KICAD_WEB_ENABLE_SCH

    if( SETTINGS_MANAGER* mgr = aFrame->GetSettingsManager() )
    {
        if( appCfg )
            mgr->Save( appCfg );
        if( common )
            mgr->Save( common );
    }

    if( canvas )
    {
        if( KIGFX::VIEW_CONTROLS* vc = canvas->GetViewControls() )
            vc->LoadSettings();

        bool canCallCommonSettingsChanged = ( canvas->GetView() && canvas->GetView()->GetPainter() && aFrame->GetToolManager() );
#ifdef KICAD_WEB_ENABLE_PCB
        if( aFrame->IsType( FRAME_PCB_EDITOR ) || aFrame->IsType( FRAME_FOOTPRINT_EDITOR ) )
        {
            PCB_BASE_EDIT_FRAME* pcbFrame = static_cast<PCB_BASE_EDIT_FRAME*>( aFrame );
            if( !pcbFrame->GetBoard() || !pcbFrame->GetAppearancePanel() )
                canCallCommonSettingsChanged = false;
        }
#endif
#ifdef KICAD_WEB_ENABLE_SCH
        if( aFrame->IsType( FRAME_SCH ) )
        {
            SCH_EDIT_FRAME* schEdit = static_cast<SCH_EDIT_FRAME*>( aFrame );
            if( !schEdit->GetCurrentSheet().LastScreen() )
                canCallCommonSettingsChanged = false;
        }
#endif

        if( canCallCommonSettingsChanged )
            aFrame->CommonSettingsChanged( 0 );

        // Re-assert grid/cursor options and custom stepMm after CommonSettingsChanged()
        // (CommonSettingsChanged invokes ACTIONS::gridPreset using pre-boot m_grids).
        aFrame->SetGridVisibility( gridVisible );
        aFrame->SetGridOverrides( overridesEnabled );
        galOpts.m_gridStyle = static_cast<KIGFX::GRID_STYLE>( styleInt );
        galOpts.m_gridMinSpacing = minSpacingPx;
        galOpts.SetCursorMode( static_cast<KIGFX::CROSS_HAIR_MODE>( cursorInt ) );
        galOpts.NotifyChanged();

        if( KIGFX::GAL* gal = canvas->GetGAL() )
        {
            if( stepMm > 0.0 )
            {
                const double iu = stepMm * aIuPerMm;
                gal->SetGridSize( VECTOR2D( iu, iu ) );
            }
            gal->SetGridVisibility( gridVisible );
        }

        if( KIGFX::VIEW* view = canvas->GetView() )
            view->MarkTargetDirty( KIGFX::TARGET_NONCACHED );

        canvas->Refresh();
    }

    return true;
}

inline bool FlushProjectLocalSettings( EDA_DRAW_FRAME* aFrame )
{
    if( !aFrame )
        return false;

    PROJECT& prj = aFrame->Prj();
    if( prj.IsNullProject() || prj.GetProjectPath().IsEmpty() )
        return false;

    PROJECT_LOCAL_SETTINGS& localSettings = prj.GetLocalSettings();

#ifdef KICAD_WEB_ENABLE_PCB
    if( aFrame->IsType( FRAME_PCB_EDITOR ) )
    {
        PCB_BASE_EDIT_FRAME* pcb = static_cast<PCB_BASE_EDIT_FRAME*>( aFrame );
        localSettings.m_ActiveLayer = pcb->GetActiveLayer();

        const PCB_DISPLAY_OPTIONS& opts = pcb->GetDisplayOptions();
        localSettings.m_ContrastModeDisplay = opts.m_ContrastModeDisplay;
        localSettings.m_NetColorMode        = opts.m_NetColorMode;
        localSettings.m_TrackOpacity        = opts.m_TrackOpacity;
        localSettings.m_ViaOpacity          = opts.m_ViaOpacity;
        localSettings.m_PadOpacity          = opts.m_PadOpacity;
        localSettings.m_ZoneOpacity         = opts.m_ZoneOpacity;
        localSettings.m_ZoneDisplayMode     = opts.m_ZoneDisplayMode;
        localSettings.m_ImageOpacity        = opts.m_ImageOpacity;
        localSettings.m_ShapeOpacity        = opts.m_FilledShapeOpacity;

        if( BOARD* board = pcb->GetBoard() )
        {
            localSettings.m_AutoTrackWidth = pcb->GetDesignSettings().m_UseConnectedTrackWidth;

            if( PCB_DRAW_PANEL_GAL* canvas = pcb->GetCanvas() )
            {
                if( KIGFX::VIEW* view = canvas->GetView() )
                {
                    if( view->GetPainter() )
                    {
                        auto* rs = static_cast<KIGFX::PCB_RENDER_SETTINGS*>( view->GetPainter()->GetSettings() );
                        if( rs )
                        {
                            const NETINFO_LIST& nets = board->GetNetInfo();
                            localSettings.m_HiddenNets.clear();
                            for( int netcode : rs->GetHiddenNets() )
                            {
                                if( NETINFO_ITEM* net = nets.GetNetItem( netcode ) )
                                    localSettings.m_HiddenNets.emplace_back( net->GetNetname() );
                            }
                        }
                    }
                }
            }
        }
    }
#endif // KICAD_WEB_ENABLE_PCB

    return localSettings.SaveToFile( prj.GetProjectPath() );
}

} // namespace kicad_web_profile

#endif // KICAD_WEB_PROFILE_H
