/*
 * This program source code file is part of KiCad Web GUI (GPLv3+).
 *
 * Shared C++20 live ToolParams & 4-Editor Outline bridge helpers for
 * KiCad WebAssembly editors (PCB_EDIT_FRAME, FOOTPRINT_EDIT_FRAME,
 * SCH_EDIT_FRAME, SYMBOL_EDIT_FRAME).
 *
 * Licensed under the GNU General Public License version 3 or later.
 */

#ifndef KICAD_WEB_TOOL_PARAMS_H
#define KICAD_WEB_TOOL_PARAMS_H

#include <algorithm>
#include <array>
#include <cmath>
#include <cstdlib>
#include <iomanip>
#include <memory>
#include <sstream>
#include <string>
#include <utility>
#include <vector>

#include <nlohmann/json.hpp>
#include <wx/string.h>

#include <base_units.h>
#include <class_draw_panel_gal.h>
#include <eda_draw_frame.h>
#include <eda_units.h>
#include <frame_type.h>
#include <gal/graphics_abstraction_layer.h>
#include <layer_ids.h>
#include <settings/app_settings.h>
#include <tool/tool_base.h>
#include <tool/tool_manager.h>
#include <view/view.h>

#include "kicad_web_props_common.h"
#include "kicad_web_profile.h"

#ifdef KICAD_WEB_ENABLE_PCB
#include <board.h>
#include <board_design_settings.h>
#include <footprint.h>
#include <footprint_edit_frame.h>
#include <footprint_editor_settings.h>
#include <lset.h>
#include <pad.h>
#include <padstack.h>
#include <pcb_base_edit_frame.h>
#include <pcb_base_frame.h>
#include <pcb_draw_panel_gal.h>
#include <pcb_edit_frame.h>
#include <pcb_field.h>
#include <pcb_text.h>
#include <pcbnew_settings.h>
#include <router/pns_routing_settings.h>
#endif // KICAD_WEB_ENABLE_PCB

#ifdef KICAD_WEB_ENABLE_SCH
#include <default_values.h>
#include <eeschema_settings.h>
#include <lib_symbol.h>
#include <sch_base_frame.h>
#include <sch_draw_panel.h>
#include <sch_edit_frame.h>
#include <sch_field.h>
#include <sch_pin.h>
#include <sch_screen.h>
#include <sch_sheet_path.h>
#include <sch_symbol.h>
#include <schematic.h>
#include <schematic_settings.h>
#include <symbol_editor/symbol_edit_frame.h>
#include <symbol_editor/symbol_editor_settings.h>
#endif // KICAD_WEB_ENABLE_SCH

namespace kicad_web_tool_params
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

inline std::string FormatDimMm( double aVal )
{
    std::ostringstream oss;
    oss << std::fixed << std::setprecision( 3 ) << Round4( aVal );
    std::string s = oss.str();
    const size_t dot = s.find( '.' );
    if( dot != std::string::npos )
    {
        while( s.size() > dot + 1 && s.back() == '0' )
            s.pop_back();
        if( s.back() == '.' )
            s.pop_back();
    }
    return s;
}

inline bool ParseDouble( const json& aVal, double& aOut )
{
    if( aVal.is_number() )
    {
        const double v = aVal.get<double>();
        if( !std::isfinite( v ) )
            return false;
        aOut = v;
        return true;
    }

    if( aVal.is_string() )
    {
        std::string s = aVal.get<std::string>();
        if( s.empty() )
            return false;
        std::replace( s.begin(), s.end(), ',', '.' );
        const char* start = s.c_str();
        char*       end = nullptr;
        const double v = std::strtod( start, &end );
        if( end == start || !std::isfinite( v ) )
            return false;
        while( *end == ' ' || *end == '\t' )
            ++end;
        if( *end != '\0' )
            return false;
        aOut = v;
        return true;
    }

    return false;
}

inline bool ParseBool( const json& aVal, bool& aOut )
{
    if( aVal.is_boolean() )
    {
        aOut = aVal.get<bool>();
        return true;
    }

    if( aVal.is_number() )
    {
        aOut = ( aVal.get<double>() != 0.0 );
        return true;
    }

    if( aVal.is_string() )
    {
        const std::string s = aVal.get<std::string>();
        if( s == "true" || s == "1" )
        {
            aOut = true;
            return true;
        }
        if( s == "false" || s == "0" )
        {
            aOut = false;
            return true;
        }
    }

    return false;
}

inline bool ParseString( const json& aVal, std::string& aOut )
{
    if( aVal.is_string() )
    {
        aOut = aVal.get<std::string>();
        return true;
    }

    if( aVal.is_number_integer() )
    {
        aOut = std::to_string( aVal.get<long long>() );
        return true;
    }

    return false;
}

inline std::string ResolveEffectiveToolId( EDA_DRAW_FRAME* aFrame, const std::string& aToolId )
{
    if( !aToolId.empty() )
        return aToolId;

    if( !aFrame )
        return "";

    TOOL_MANAGER* tm = aFrame->GetToolManager();
    TOOL_BASE*    cur = tm ? tm->GetCurrentTool() : nullptr;
    if( !cur )
        return "";

    const std::string& name = cur->GetName();
    if( name.find( "InteractiveSelection" ) != std::string::npos )
        return "select";

    if( name.find( "InteractiveRouter" ) != std::string::npos
        || name.find( "InteractiveDrawingLineWireBus" ) != std::string::npos )
    {
        return "line";
    }

    if( name.find( "PadTool" ) != std::string::npos
        || name.find( "PinEditing" ) != std::string::npos )
    {
        return "place";
    }

    return name;
}

inline void ReadLiveGrid( EDA_DRAW_FRAME* aFrame, double aIuPerMm, bool& aOutVisible, double& aOutStepMm )
{
    aOutVisible = aFrame ? aFrame->IsGridVisible() : true;
    aOutStepMm = 0.5;

    if( aFrame && aIuPerMm > 0.0 )
    {
        if( auto* canvas = aFrame->GetCanvas() )
        {
            if( auto* gal = canvas->GetGAL() )
            {
                const VECTOR2D sz = gal->GetGridSize();
                if( sz.x > 0.0 )
                    aOutStepMm = Round4( sz.x / aIuPerMm );
            }
        }
    }
}

inline bool ApplyLiveGridParam( EDA_DRAW_FRAME* aFrame,
                                const std::string& aFieldId,
                                const json& aVal,
                                double aIuPerMm,
                                double aMinStepMm,
                                double aMaxStepMm )
{
    if( !aFrame || aIuPerMm <= 0.0 )
        return false;

    bool   curVis = true;
    double curStep = 0.5;
    ReadLiveGrid( aFrame, aIuPerMm, curVis, curStep );

    if( aFieldId == "gridVisible" )
    {
        bool vis = true;
        if( !ParseBool( aVal, vis ) )
            return false;

        kicad_web_props::ApplyGridState( aFrame, vis, curStep, aIuPerMm );

        if( APP_SETTINGS_BASE* cfg = kicad_web_profile::ResolveAppSettings( aFrame ) )
        {
            if( WINDOW_SETTINGS* winCfg = aFrame->GetWindowSettings( cfg ) )
                winCfg->grid.show = vis;
        }
        if( auto* canvas = aFrame->GetCanvas() )
        {
            if( auto* gal = canvas->GetGAL() )
                gal->SetGridVisibility( vis );
        }
        return true;
    }

    if( aFieldId == "gridStepMm" )
    {
        double step = 0.0;
        if( !ParseDouble( aVal, step ) || step <= 0.0 )
            return false;

        step = std::clamp( step, aMinStepMm, aMaxStepMm );
        kicad_web_props::ApplyGridState( aFrame, curVis, step, aIuPerMm );
        return true;
    }

    return false;
}

#ifdef KICAD_WEB_ENABLE_PCB

inline bool IsValidPcbToolParamId( const PCB_BASE_EDIT_FRAME* aFrame, const std::string& aFieldId )
{
    if( !aFrame )
        return false;

    if( aFieldId == "activeLayerId" || aFieldId == "lineWidthMm"
        || aFieldId == "gridStepMm" || aFieldId == "gridVisible" )
    {
        return true;
    }

    if( aFrame->IsType( FRAME_FOOTPRINT_EDITOR ) )
    {
        return aFieldId == "padType" || aFieldId == "padShape"
            || aFieldId == "padSizeXMm" || aFieldId == "padSizeYMm"
            || aFieldId == "padDrillMm" || aFieldId == "padRoundRectRatio";
    }

    return aFieldId == "trackWidthMm" || aFieldId == "viaDiameterMm"
        || aFieldId == "viaDrillMm" || aFieldId == "routerMode";
}

inline std::string PnsModeToString( PNS::PNS_MODE aMode )
{
    switch( aMode )
    {
    case PNS::RM_MarkObstacles: return "highlight";
    case PNS::RM_Shove:         return "shove";
    case PNS::RM_Walkaround:
    default:                    return "walkaround";
    }
}

inline bool ParsePnsMode( const std::string& aStr, PNS::PNS_MODE& aOut )
{
    if( aStr == "highlight" )
    {
        aOut = PNS::RM_MarkObstacles;
        return true;
    }
    if( aStr == "shove" )
    {
        aOut = PNS::RM_Shove;
        return true;
    }
    if( aStr == "walkaround" )
    {
        aOut = PNS::RM_Walkaround;
        return true;
    }
    return false;
}

inline std::string PadTypeToString( PAD_ATTRIB aAttr )
{
    switch( aAttr )
    {
    case PAD_ATTRIB::SMD:
    case PAD_ATTRIB::CONN: return "smd";
    case PAD_ATTRIB::NPTH: return "np_thru_hole";
    case PAD_ATTRIB::PTH:
    default:               return "thru_hole";
    }
}

inline std::string PadShapeToString( PAD_SHAPE aShape )
{
    switch( aShape )
    {
    case PAD_SHAPE::RECTANGLE: return "rect";
    case PAD_SHAPE::CIRCLE:    return "circle";
    case PAD_SHAPE::OVAL:      return "oval";
    case PAD_SHAPE::ROUNDRECT:
    default:                   return "roundrect";
    }
}

inline std::string GetPcbToolParamsJson( PCB_BASE_EDIT_FRAME* aFrame, const std::string& aToolId )
{
    if( !aFrame || !aFrame->GetBoard() )
        return "[]";

    const std::string effTool = ResolveEffectiveToolId( aFrame, aToolId );
    if( effTool.empty() || effTool == "select" || effTool == "pan" )
        return "[]";

    BOARD*                       board = aFrame->GetBoard();
    const bool                   isFp = aFrame->IsType( FRAME_FOOTPRINT_EDITOR );
    const BOARD_DESIGN_SETTINGS& bds = aFrame->GetDesignSettings();
    const PCB_LAYER_ID           activeLayer = aFrame->GetActiveLayer();
    const std::string            activeLayerStr = ToUtf8( BOARD::GetStandardLayerName( activeLayer ) );

    bool   gridVisible = true;
    double gridStepMm = 0.5;
    ReadLiveGrid( aFrame, PCB_IU_PER_MM, gridVisible, gridStepMm );

    const int layerClass = std::clamp( bds.GetLayerClass( activeLayer ), 0, LAYER_CLASS_COUNT - 1 );
    const double lineWidthMm = Round4( static_cast<double>( bds.m_LineThickness[layerClass] ) / PCB_IU_PER_MM );

    json fields = json::array();

    if( isFp )
    {
        static constexpr std::array<PCB_LAYER_ID, 14> kFootprintLayers = {
            F_Cu, B_Cu, F_SilkS, B_SilkS, F_Fab, B_Fab, F_CrtYd, B_CrtYd,
            F_Mask, B_Mask, F_Paste, B_Paste, Edge_Cuts, Dwgs_User
        };

        json layerChoices = json::array();
        for( PCB_LAYER_ID lid : kFootprintLayers )
        {
            const std::string stdName = ToUtf8( BOARD::GetStandardLayerName( lid ) );
            const std::string dispName = ToUtf8( board->GetLayerName( lid ) );
            const std::string label = ( !dispName.empty() && dispName != stdName )
                ? ( stdName + " · " + dispName )
                : stdName;
            layerChoices.push_back( { { "value", stdName }, { "label", label } } );
        }

        fields.push_back( {
            { "id", "activeLayerId" },
            { "label", "Active Layer" },
            { "kind", "enum" },
            { "value", activeLayerStr },
            { "choices", std::move( layerChoices ) },
        } );

        if( const PAD* pad = bds.m_Pad_Master.get() )
        {
            fields.push_back( {
                { "id", "padType" },
                { "label", "Pad Type" },
                { "kind", "enum" },
                { "value", PadTypeToString( pad->GetAttribute() ) },
                { "choices", json::array( {
                    { { "value", "smd" }, { "label", "SMD" } },
                    { { "value", "thru_hole" }, { "label", "Through-Hole" } },
                    { { "value", "np_thru_hole" }, { "label", "NPTH" } },
                } ) },
            } );

            fields.push_back( {
                { "id", "padShape" },
                { "label", "Pad Shape" },
                { "kind", "enum" },
                { "value", PadShapeToString( pad->GetFrontShape() ) },
                { "choices", json::array( {
                    { { "value", "rect" }, { "label", "Rectangle" } },
                    { { "value", "roundrect" }, { "label", "Rounded Rect" } },
                    { { "value", "circle" }, { "label", "Circle" } },
                    { { "value", "oval" }, { "label", "Oval" } },
                } ) },
            } );

            fields.push_back( {
                { "id", "padSizeXMm" },
                { "label", "Pad Width" },
                { "kind", "unit" },
                { "value", Round4( static_cast<double>( pad->GetSizeX() ) / PCB_IU_PER_MM ) },
                { "unit", "mm" },
                { "min", 0.05 },
                { "max", 50 },
                { "step", 0.05 },
            } );

            fields.push_back( {
                { "id", "padSizeYMm" },
                { "label", "Pad Height" },
                { "kind", "unit" },
                { "value", Round4( static_cast<double>( pad->GetSizeY() ) / PCB_IU_PER_MM ) },
                { "unit", "mm" },
                { "min", 0.05 },
                { "max", 50 },
                { "step", 0.05 },
            } );

            fields.push_back( {
                { "id", "padDrillMm" },
                { "label", "Pad Drill" },
                { "kind", "unit" },
                { "value", Round4( static_cast<double>( pad->GetDrillSizeX() ) / PCB_IU_PER_MM ) },
                { "unit", "mm" },
                { "min", 0 },
                { "max", 50 },
                { "step", 0.05 },
            } );

            fields.push_back( {
                { "id", "padRoundRectRatio" },
                { "label", "Corner Radius Ratio" },
                { "kind", "number" },
                { "value", Round4( pad->GetFrontRoundRectRadiusRatio() * 100.0 ) },
                { "unit", "%" },
                { "min", 0 },
                { "max", 50 },
                { "step", 1 },
            } );
        }
    }
    else
    {
        json layerChoices = json::array();
        for( PCB_LAYER_ID lid : board->GetEnabledLayers().UIOrder() )
        {
            const std::string stdName = ToUtf8( BOARD::GetStandardLayerName( lid ) );
            const std::string dispName = ToUtf8( board->GetLayerName( lid ) );
            const std::string label = ( !dispName.empty() && dispName != stdName )
                ? ( stdName + " · " + dispName )
                : stdName;
            layerChoices.push_back( { { "value", stdName }, { "label", label } } );
        }

        fields.push_back( {
            { "id", "activeLayerId" },
            { "label", "Active Layer" },
            { "kind", "enum" },
            { "value", activeLayerStr },
            { "choices", std::move( layerChoices ) },
        } );

        fields.push_back( {
            { "id", "trackWidthMm" },
            { "label", "Track Width" },
            { "kind", "unit" },
            { "value", Round4( static_cast<double>( bds.GetCurrentTrackWidth() ) / PCB_IU_PER_MM ) },
            { "unit", "mm" },
            { "min", 0.05 },
            { "max", 10 },
            { "step", 0.05 },
        } );

        fields.push_back( {
            { "id", "viaDiameterMm" },
            { "label", "Via Diameter" },
            { "kind", "unit" },
            { "value", Round4( static_cast<double>( bds.GetCurrentViaSize() ) / PCB_IU_PER_MM ) },
            { "unit", "mm" },
            { "min", 0.1 },
            { "max", 10 },
            { "step", 0.05 },
        } );

        fields.push_back( {
            { "id", "viaDrillMm" },
            { "label", "Via Drill" },
            { "kind", "unit" },
            { "value", Round4( static_cast<double>( bds.GetCurrentViaDrill() ) / PCB_IU_PER_MM ) },
            { "unit", "mm" },
            { "min", 0.05 },
            { "max", 9.5 },
            { "step", 0.05 },
        } );

        std::string routerMode = "walkaround";
        if( PCBNEW_SETTINGS* cfg = aFrame->GetPcbNewSettings() )
        {
            if( cfg->m_PnsSettings )
                routerMode = PnsModeToString( cfg->m_PnsSettings->Mode() );
        }

        fields.push_back( {
            { "id", "routerMode" },
            { "label", "Router Mode" },
            { "kind", "enum" },
            { "value", routerMode },
            { "choices", json::array( {
                { { "value", "highlight" }, { "label", "Highlight" } },
                { { "value", "shove" }, { "label", "Shove" } },
                { { "value", "walkaround" }, { "label", "Walk Around" } },
            } ) },
        } );
    }

    fields.push_back( {
        { "id", "lineWidthMm" },
        { "label", "Line Width" },
        { "kind", "unit" },
        { "value", lineWidthMm },
        { "unit", "mm" },
        { "min", 0.01 },
        { "max", 5 },
        { "step", 0.05 },
    } );

    fields.push_back( {
        { "id", "gridStepMm" },
        { "label", "Grid Step" },
        { "kind", "unit" },
        { "value", gridStepMm },
        { "unit", "mm" },
        { "min", 0.01 },
        { "max", 25 },
        { "step", 0.05 },
    } );

    fields.push_back( {
        { "id", "gridVisible" },
        { "label", "Show Grid" },
        { "kind", "boolean" },
        { "value", gridVisible },
    } );

    return fields.dump();
}

inline bool SetPcbToolParamJson( PCB_BASE_EDIT_FRAME* aFrame,
                                 const std::string& aFieldId,
                                 const std::string& aValueJson,
                                 bool* aOutLayerChanged,
                                 bool* aOutGridChanged )
{
    if( aOutLayerChanged )
        *aOutLayerChanged = false;
    if( aOutGridChanged )
        *aOutGridChanged = false;

    if( !aFrame || !aFrame->GetBoard() || !IsValidPcbToolParamId( aFrame, aFieldId ) )
        return false;

    const json val = json::parse( aValueJson, nullptr, /*allow_exceptions*/ false );
    if( val.is_discarded() )
        return false;

    BOARD*                 board = aFrame->GetBoard();
    const bool             isFp = aFrame->IsType( FRAME_FOOTPRINT_EDITOR );
    BOARD_DESIGN_SETTINGS& bds = aFrame->GetDesignSettings();

    if( aFieldId == "gridStepMm" || aFieldId == "gridVisible" )
    {
        const bool ok = ApplyLiveGridParam( aFrame, aFieldId, val, PCB_IU_PER_MM, 0.01, 25.0 );
        if( ok && aOutGridChanged )
            *aOutGridChanged = true;
        return ok;
    }

    if( aFieldId == "activeLayerId" )
    {
        std::string layerStr;
        if( !ParseString( val, layerStr ) || layerStr.empty() )
            return false;

        PCB_LAYER_ID targetLayer = UNDEFINED_LAYER;
        for( PCB_LAYER_ID lid : board->GetEnabledLayers().UIOrder() )
        {
            if( ToUtf8( BOARD::GetStandardLayerName( lid ) ) == layerStr
                || ToUtf8( board->GetLayerName( lid ) ) == layerStr )
            {
                targetLayer = lid;
                break;
            }
        }

        if( targetLayer == UNDEFINED_LAYER || !board->GetEnabledLayers().Contains( targetLayer ) )
            return false;

        if( PCB_EDIT_FRAME* pe = dynamic_cast<PCB_EDIT_FRAME*>( aFrame ) )
        {
            pe->SetActiveLayer( targetLayer, /* aForceRedraw */ true );
        }
        else
        {
            aFrame->SetActiveLayer( targetLayer );
            if( auto* canvas = aFrame->GetCanvas() )
                canvas->Refresh();
        }

        if( aOutLayerChanged )
            *aOutLayerChanged = true;
        return true;
    }

    if( aFieldId == "lineWidthMm" )
    {
        double mm = 0.0;
        if( !ParseDouble( val, mm ) )
            return false;
        mm = std::clamp( mm, 0.01, 5.0 );
        const int cls = std::clamp( bds.GetLayerClass( aFrame->GetActiveLayer() ), 0, LAYER_CLASS_COUNT - 1 );
        bds.m_LineThickness[cls] = pcbIUScale.mmToIU( mm );
        if( auto* canvas = aFrame->GetCanvas() )
            canvas->Refresh();
        return true;
    }

    if( !isFp )
    {
        if( aFieldId == "trackWidthMm" )
        {
            double mm = 0.0;
            if( !ParseDouble( val, mm ) )
                return false;
            mm = std::clamp( mm, 0.05, 10.0 );
            bds.SetCustomTrackWidth( pcbIUScale.mmToIU( mm ) );
            bds.UseCustomTrackViaSize( true );
            return true;
        }

        if( aFieldId == "viaDiameterMm" )
        {
            double mm = 0.0;
            if( !ParseDouble( val, mm ) )
                return false;
            mm = std::clamp( mm, 0.1, 10.0 );
            bds.SetCustomViaSize( pcbIUScale.mmToIU( mm ) );
            bds.UseCustomTrackViaSize( true );
            return true;
        }

        if( aFieldId == "viaDrillMm" )
        {
            double mm = 0.0;
            if( !ParseDouble( val, mm ) )
                return false;
            mm = std::clamp( mm, 0.05, 9.5 );
            bds.SetCustomViaDrill( pcbIUScale.mmToIU( mm ) );
            bds.UseCustomTrackViaSize( true );
            return true;
        }

        if( aFieldId == "routerMode" )
        {
            std::string modeStr;
            PNS::PNS_MODE mode = PNS::RM_Walkaround;
            if( !ParseString( val, modeStr ) || !ParsePnsMode( modeStr, mode ) )
                return false;

            PCBNEW_SETTINGS* cfg = aFrame->GetPcbNewSettings();
            if( !cfg )
                return false;

            if( !cfg->m_PnsSettings )
                cfg->m_PnsSettings = std::make_unique<PNS::ROUTING_SETTINGS>( cfg, "tools.pns" );

            cfg->m_PnsSettings->SetMode( mode );
            cfg->Set<int>( "tools.pns.mode", static_cast<int>( mode ) );
            return true;
        }

        return false;
    }

    PAD* pad = bds.m_Pad_Master.get();
    if( !pad )
        return false;

    if( aFieldId == "padType" )
    {
        std::string typeStr;
        if( !ParseString( val, typeStr ) )
            return false;

        if( typeStr == "smd" )
        {
            pad->SetAttribute( PAD_ATTRIB::SMD );
            pad->SetLayerSet( PAD::SMDMask() );
        }
        else if( typeStr == "thru_hole" )
        {
            pad->SetAttribute( PAD_ATTRIB::PTH );
            pad->SetLayerSet( PAD::PTHMask() );
            if( pad->GetDrillSizeX() <= 0 || pad->GetDrillSizeY() <= 0 )
            {
                const int maxHalf = std::min( pad->GetSizeX(), pad->GetSizeY() ) / 2;
                const int d = std::max( pcbIUScale.mmToIU( 0.2 ),
                                        std::min( pcbIUScale.mmToIU( DEFAULT_PAD_DRILL_DIAMETER_MM ), maxHalf ) );
                if( pad->GetDrillShape() == PAD_DRILL_SHAPE::UNDEFINED )
                    pad->SetDrillShape( PAD_DRILL_SHAPE::CIRCLE );
                pad->SetDrillSize( VECTOR2I( d, d ) );
            }
        }
        else if( typeStr == "np_thru_hole" )
        {
            pad->SetAttribute( PAD_ATTRIB::NPTH );
            pad->SetLayerSet( PAD::UnplatedHoleMask() );
            if( pad->GetDrillSizeX() <= 0 || pad->GetDrillSizeY() <= 0 )
            {
                const int maxHalf = std::min( pad->GetSizeX(), pad->GetSizeY() ) / 2;
                const int d = std::max( pcbIUScale.mmToIU( 0.2 ),
                                        std::min( pcbIUScale.mmToIU( DEFAULT_PAD_DRILL_DIAMETER_MM ), maxHalf ) );
                if( pad->GetDrillShape() == PAD_DRILL_SHAPE::UNDEFINED )
                    pad->SetDrillShape( PAD_DRILL_SHAPE::CIRCLE );
                pad->SetDrillSize( VECTOR2I( d, d ) );
            }
        }
        else
        {
            return false;
        }

        return true;
    }

    if( aFieldId == "padShape" )
    {
        std::string shapeStr;
        if( !ParseString( val, shapeStr ) )
            return false;

        PAD_SHAPE shape = PAD_SHAPE::ROUNDRECT;
        if( shapeStr == "rect" )
            shape = PAD_SHAPE::RECTANGLE;
        else if( shapeStr == "roundrect" )
            shape = PAD_SHAPE::ROUNDRECT;
        else if( shapeStr == "circle" )
            shape = PAD_SHAPE::CIRCLE;
        else if( shapeStr == "oval" )
            shape = PAD_SHAPE::OVAL;
        else
            return false;

        pad->SetFrontShape( shape );
        pad->SetShape( PADSTACK::ALL_LAYERS, shape );
        return true;
    }

    if( aFieldId == "padSizeXMm" )
    {
        double mm = 0.0;
        if( !ParseDouble( val, mm ) )
            return false;
        pad->SetSizeX( pcbIUScale.mmToIU( std::clamp( mm, 0.05, 50.0 ) ) );
        return true;
    }

    if( aFieldId == "padSizeYMm" )
    {
        double mm = 0.0;
        if( !ParseDouble( val, mm ) )
            return false;
        pad->SetSizeY( pcbIUScale.mmToIU( std::clamp( mm, 0.05, 50.0 ) ) );
        return true;
    }

    if( aFieldId == "padDrillMm" )
    {
        double mm = 0.0;
        if( !ParseDouble( val, mm ) )
            return false;
        mm = std::clamp( mm, 0.0, 50.0 );
        const int d = pcbIUScale.mmToIU( mm );
        if( d <= 0 )
        {
            pad->SetDrillSize( VECTOR2I( 0, 0 ) );
        }
        else
        {
            if( pad->GetDrillShape() == PAD_DRILL_SHAPE::UNDEFINED )
                pad->SetDrillShape( PAD_DRILL_SHAPE::CIRCLE );
            pad->SetDrillSize( VECTOR2I( d, d ) );
        }
        return true;
    }

    if( aFieldId == "padRoundRectRatio" )
    {
        double pct = 0.0;
        if( !ParseDouble( val, pct ) )
            return false;
        pad->SetFrontRoundRectRadiusRatio( std::clamp( pct / 100.0, 0.0, 0.5 ) );
        return true;
    }

    return false;
}

inline std::string GetPcbOutlineJson( PCB_BASE_EDIT_FRAME* aFrame )
{
    if( !aFrame || !aFrame->GetBoard() )
        return "[]";

    BOARD* board = aFrame->GetBoard();
    json   out = json::array();

    if( aFrame->IsType( FRAME_FOOTPRINT_EDITOR ) )
    {
        FOOTPRINT* fp = board->GetFirstFootprint();
        if( !fp )
            return "[]";

        for( PAD* pad : fp->Pads() )
        {
            if( !pad )
                continue;

            const std::string num = ToUtf8( pad->GetNumber() );
            std::string       typeStr = "PTH";
            switch( pad->GetAttribute() )
            {
            case PAD_ATTRIB::SMD:  typeStr = "SMD";  break;
            case PAD_ATTRIB::CONN: typeStr = "CONN"; break;
            case PAD_ATTRIB::NPTH: typeStr = "NPTH"; break;
            default:               typeStr = "PTH";  break;
            }

            const std::string sx = FormatDimMm( static_cast<double>( pad->GetSizeX() ) / PCB_IU_PER_MM );
            const std::string sy = FormatDimMm( static_cast<double>( pad->GetSizeY() ) / PCB_IU_PER_MM );

            out.push_back( {
                { "id", ToUtf8( pad->m_Uuid.AsString() ) },
                { "ref", num.empty() ? std::string( "Pad" ) : num },
                { "value", typeStr + " " + sx + "×" + sy + "mm" },
                { "kind", "pad" },
                { "selected", pad->IsSelected() },
            } );
        }

        for( PCB_FIELD* fld : fp->GetFields() )
        {
            if( !fld )
                continue;

            out.push_back( {
                { "id", ToUtf8( fld->m_Uuid.AsString() ) },
                { "ref", ToUtf8( fld->GetName() ) },
                { "value", ToUtf8( fld->GetText() ) },
                { "kind", "field" },
                { "selected", fld->IsSelected() },
            } );
        }

        for( BOARD_ITEM* item : fp->GraphicalItems() )
        {
            if( !item || item->Type() != PCB_TEXT_T )
                continue;

            auto* txt = static_cast<PCB_TEXT*>( item );
            out.push_back( {
                { "id", ToUtf8( txt->m_Uuid.AsString() ) },
                { "ref", "Text" },
                { "value", ToUtf8( txt->GetText() ) },
                { "kind", "text" },
                { "selected", txt->IsSelected() },
            } );
        }

        return out.dump();
    }

    for( FOOTPRINT* fp : board->Footprints() )
    {
        if( !fp )
            continue;

        out.push_back( {
            { "id", ToUtf8( fp->m_Uuid.AsString() ) },
            { "ref", ToUtf8( fp->GetReference() ) },
            { "value", ToUtf8( fp->GetValue() ) },
            { "kind", "footprint" },
            { "selected", fp->IsSelected() },
        } );
    }

    return out.dump();
}

#endif // KICAD_WEB_ENABLE_PCB

#ifdef KICAD_WEB_ENABLE_SCH

inline constexpr double kMmPerMil = 0.0254;

inline bool IsValidSchToolParamId( const SCH_BASE_FRAME* aFrame, const std::string& aFieldId )
{
    if( !aFrame )
        return false;

    if( aFieldId == "lineWidthMm" || aFieldId == "defaultTextSizeMm"
        || aFieldId == "gridStepMm" || aFieldId == "gridVisible" )
    {
        return true;
    }

    if( aFrame->IsType( FRAME_SCH_SYMBOL_EDITOR ) )
    {
        return aFieldId == "pinLengthMm" || aFieldId == "pinNameSizeMm"
            || aFieldId == "pinNumberSizeMm";
    }

    return aFieldId == "wireAngleMode";
}

inline std::string LineModeToString( int aLineMode )
{
    switch( aLineMode )
    {
    case LINE_MODE_FREE: return "free";
    case LINE_MODE_45:   return "45";
    case LINE_MODE_90:
    default:             return "90";
    }
}

inline bool ParseLineMode( const std::string& aModeStr, int& aOutMode )
{
    if( aModeStr == "90" )
    {
        aOutMode = LINE_MODE_90;
        return true;
    }
    if( aModeStr == "45" )
    {
        aOutMode = LINE_MODE_45;
        return true;
    }
    if( aModeStr == "free" )
    {
        aOutMode = LINE_MODE_FREE;
        return true;
    }
    return false;
}

inline void RefreshSchAfterSettingsChange( SCH_BASE_FRAME* aFrame )
{
    if( !aFrame )
        return;

    auto* canvas = aFrame->GetCanvas();
    if( !canvas )
        return;

    bool   gridVisible = aFrame->IsGridVisible();
    VECTOR2D gridSize( 0.0, 0.0 );
    if( KIGFX::GAL* gal = canvas->GetGAL() )
        gridSize = gal->GetGridSize();

    bool canCallCommonSettingsChanged =
        ( canvas->GetView() && canvas->GetView()->GetPainter() && aFrame->GetToolManager() );

    if( aFrame->IsType( FRAME_SCH ) )
    {
        auto* schEdit = static_cast<SCH_EDIT_FRAME*>( aFrame );
        if( !schEdit->GetCurrentSheet().LastScreen() )
            canCallCommonSettingsChanged = false;
    }

    if( canCallCommonSettingsChanged )
        aFrame->CommonSettingsChanged( 0 );

    // Preserve live grid visibility & step across CommonSettingsChanged()
    aFrame->SetGridVisibility( gridVisible );
    if( KIGFX::GAL* gal = canvas->GetGAL() )
    {
        if( gridSize.x > 0.0 && gridSize.y > 0.0 )
            gal->SetGridSize( gridSize );
        gal->SetGridVisibility( gridVisible );
    }
    if( KIGFX::VIEW* view = canvas->GetView() )
        view->MarkTargetDirty( KIGFX::TARGET_NONCACHED );

    canvas->Refresh();
}

inline std::string GetSchToolParamsJson( SCH_BASE_FRAME* aFrame, const std::string& aToolId )
{
    if( !aFrame )
        return "[]";

    const std::string effTool = ResolveEffectiveToolId( aFrame, aToolId );
    if( effTool.empty() || effTool == "select" || effTool == "pan" )
        return "[]";

    bool   gridVisible = true;
    double gridStepMm = 1.27;
    ReadLiveGrid( aFrame, SCH_IU_PER_MM, gridVisible, gridStepMm );

    json fields = json::array();

    if( aFrame->IsType( FRAME_SCH_SYMBOL_EDITOR ) )
    {
        SYMBOL_EDITOR_SETTINGS* cfg = aFrame->libeditconfig();
        const int pinLengthMils = cfg ? cfg->m_Defaults.pin_length : DEFAULT_PIN_LENGTH;
        const int pinNameMils = cfg ? cfg->m_Defaults.pin_name_size : DEFAULT_PINNAME_SIZE;
        const int pinNumMils = cfg ? cfg->m_Defaults.pin_num_size : DEFAULT_PINNUM_SIZE;
        const int lineWidthMils = cfg ? cfg->m_Defaults.line_width : 0;
        const int textSizeMils = cfg ? cfg->m_Defaults.text_size : DEFAULT_TEXT_SIZE;

        fields.push_back( {
            { "id", "pinLengthMm" },
            { "label", "Pin Length" },
            { "kind", "unit" },
            { "value", Round4( static_cast<double>( pinLengthMils ) * kMmPerMil ) },
            { "unit", "mm" },
            { "min", 0.25 },
            { "max", 25 },
            { "step", 0.25 },
        } );

        fields.push_back( {
            { "id", "pinNameSizeMm" },
            { "label", "Pin Name Size" },
            { "kind", "unit" },
            { "value", Round4( static_cast<double>( pinNameMils ) * kMmPerMil ) },
            { "unit", "mm" },
            { "min", 0.2 },
            { "max", 10 },
            { "step", 0.1 },
        } );

        fields.push_back( {
            { "id", "pinNumberSizeMm" },
            { "label", "Pin Number Size" },
            { "kind", "unit" },
            { "value", Round4( static_cast<double>( pinNumMils ) * kMmPerMil ) },
            { "unit", "mm" },
            { "min", 0.2 },
            { "max", 10 },
            { "step", 0.1 },
        } );

        fields.push_back( {
            { "id", "lineWidthMm" },
            { "label", "Line Width" },
            { "kind", "unit" },
            { "value", Round4( static_cast<double>( lineWidthMils ) * kMmPerMil ) },
            { "unit", "mm" },
            { "min", 0 },
            { "max", 5 },
            { "step", 0.05 },
        } );

        fields.push_back( {
            { "id", "defaultTextSizeMm" },
            { "label", "Default Text Size" },
            { "kind", "unit" },
            { "value", Round4( static_cast<double>( textSizeMils ) * kMmPerMil ) },
            { "unit", "mm" },
            { "min", 0.2 },
            { "max", 20 },
            { "step", 0.1 },
        } );
    }
    else
    {
        EESCHEMA_SETTINGS* cfg = aFrame->eeconfig();
        const int lineMode = cfg ? cfg->m_Drawing.line_mode : LINE_MODE_90;
        const int textSizeMils = cfg ? cfg->m_Drawing.default_text_size : DEFAULT_TEXT_SIZE;
        const int lineWidthMils = cfg
            ? ( ( effTool == "line" ) ? cfg->m_Drawing.default_wire_thickness : cfg->m_Drawing.default_line_thickness )
            : DEFAULT_WIRE_WIDTH_MILS;

        fields.push_back( {
            { "id", "wireAngleMode" },
            { "label", "Wire Angle Mode" },
            { "kind", "enum" },
            { "value", LineModeToString( lineMode ) },
            { "choices", json::array( {
                { { "value", "90" }, { "label", "90°" } },
                { { "value", "45" }, { "label", "45°" } },
                { { "value", "free" }, { "label", "Free Angle" } },
            } ) },
        } );

        fields.push_back( {
            { "id", "defaultTextSizeMm" },
            { "label", "Default Text Size" },
            { "kind", "unit" },
            { "value", Round4( static_cast<double>( textSizeMils ) * kMmPerMil ) },
            { "unit", "mm" },
            { "min", 0.2 },
            { "max", 20 },
            { "step", 0.1 },
        } );

        fields.push_back( {
            { "id", "lineWidthMm" },
            { "label", "Line Width" },
            { "kind", "unit" },
            { "value", Round4( static_cast<double>( lineWidthMils ) * kMmPerMil ) },
            { "unit", "mm" },
            { "min", 0.05 },
            { "max", 5 },
            { "step", 0.05 },
        } );
    }

    fields.push_back( {
        { "id", "gridStepMm" },
        { "label", "Grid Step" },
        { "kind", "unit" },
        { "value", gridStepMm },
        { "unit", "mm" },
        { "min", 0.05 },
        { "max", 25 },
        { "step", 0.05 },
    } );

    fields.push_back( {
        { "id", "gridVisible" },
        { "label", "Show Grid" },
        { "kind", "boolean" },
        { "value", gridVisible },
    } );

    return fields.dump();
}

inline bool SetSchToolParamJson( SCH_BASE_FRAME* aFrame,
                                 const std::string& aFieldId,
                                 const std::string& aValueJson,
                                 bool* aOutGridChanged )
{
    if( aOutGridChanged )
        *aOutGridChanged = false;

    if( !aFrame || !IsValidSchToolParamId( aFrame, aFieldId ) )
        return false;

    const json val = json::parse( aValueJson, nullptr, /*allow_exceptions*/ false );
    if( val.is_discarded() )
        return false;

    if( aFieldId == "gridStepMm" || aFieldId == "gridVisible" )
    {
        const bool ok = ApplyLiveGridParam( aFrame, aFieldId, val, SCH_IU_PER_MM, 0.05, 25.0 );
        if( ok && aOutGridChanged )
            *aOutGridChanged = true;
        return ok;
    }

    if( aFrame->IsType( FRAME_SCH_SYMBOL_EDITOR ) )
    {
        SYMBOL_EDITOR_SETTINGS* cfg = aFrame->libeditconfig();
        if( !cfg )
            return false;

        double mm = 0.0;
        if( !ParseDouble( val, mm ) )
            return false;

        if( aFieldId == "pinLengthMm" )
        {
            mm = std::clamp( mm, 0.25, 25.0 );
            cfg->m_Defaults.pin_length = std::max( 1, static_cast<int>( std::llround( mm / kMmPerMil ) ) );
        }
        else if( aFieldId == "pinNameSizeMm" )
        {
            mm = std::clamp( mm, 0.2, 10.0 );
            cfg->m_Defaults.pin_name_size = std::max( 1, static_cast<int>( std::llround( mm / kMmPerMil ) ) );
        }
        else if( aFieldId == "pinNumberSizeMm" )
        {
            mm = std::clamp( mm, 0.2, 10.0 );
            cfg->m_Defaults.pin_num_size = std::max( 1, static_cast<int>( std::llround( mm / kMmPerMil ) ) );
        }
        else if( aFieldId == "lineWidthMm" )
        {
            mm = std::clamp( mm, 0.0, 5.0 );
            cfg->m_Defaults.line_width = std::max( 0, static_cast<int>( std::llround( mm / kMmPerMil ) ) );
        }
        else if( aFieldId == "defaultTextSizeMm" )
        {
            mm = std::clamp( mm, 0.2, 20.0 );
            cfg->m_Defaults.text_size = std::max( 1, static_cast<int>( std::llround( mm / kMmPerMil ) ) );
        }
        else
        {
            return false;
        }

        RefreshSchAfterSettingsChange( aFrame );
        return true;
    }

    EESCHEMA_SETTINGS* cfg = aFrame->eeconfig();
    if( !cfg )
        return false;

    if( aFieldId == "wireAngleMode" )
    {
        std::string modeStr;
        int         lineMode = LINE_MODE_90;
        if( !ParseString( val, modeStr ) || !ParseLineMode( modeStr, lineMode ) )
            return false;

        cfg->m_Drawing.line_mode = lineMode;
        RefreshSchAfterSettingsChange( aFrame );
        return true;
    }

    if( aFieldId == "defaultTextSizeMm" )
    {
        double mm = 0.0;
        if( !ParseDouble( val, mm ) )
            return false;
        mm = std::clamp( mm, 0.2, 20.0 );
        const int mils = std::max( 1, static_cast<int>( std::llround( mm / kMmPerMil ) ) );
        cfg->m_Drawing.default_text_size = mils;
        if( auto* ef = dynamic_cast<SCH_EDIT_FRAME*>( aFrame ) )
            ef->Schematic().Settings().m_DefaultTextSize = schIUScale.MilsToIU( mils );
        RefreshSchAfterSettingsChange( aFrame );
        return true;
    }

    if( aFieldId == "lineWidthMm" )
    {
        double mm = 0.0;
        if( !ParseDouble( val, mm ) )
            return false;
        mm = std::clamp( mm, 0.05, 5.0 );
        const int mils = std::max( 1, static_cast<int>( std::llround( mm / kMmPerMil ) ) );

        TOOL_MANAGER* tm = aFrame->GetToolManager();
        TOOL_BASE*    cur = tm ? tm->GetCurrentTool() : nullptr;
        const std::string curName = cur ? cur->GetName() : std::string();

        if( curName == "eeschema.InteractiveDrawingLineWireBus" )
        {
            cfg->m_Drawing.default_wire_thickness = mils;
        }
        else if( curName == "eeschema.InteractiveDrawing" )
        {
            cfg->m_Drawing.default_line_thickness = mils;
            if( auto* ef = dynamic_cast<SCH_EDIT_FRAME*>( aFrame ) )
                ef->Schematic().Settings().m_DefaultLineWidth = schIUScale.MilsToIU( mils );
        }
        else
        {
            cfg->m_Drawing.default_wire_thickness = mils;
            cfg->m_Drawing.default_line_thickness = mils;
            if( auto* ef = dynamic_cast<SCH_EDIT_FRAME*>( aFrame ) )
                ef->Schematic().Settings().m_DefaultLineWidth = schIUScale.MilsToIU( mils );
        }

        RefreshSchAfterSettingsChange( aFrame );
        return true;
    }

    return false;
}

inline std::string GetSchOutlineJson( SCH_BASE_FRAME* aFrame )
{
    if( !aFrame )
        return "[]";

    json out = json::array();

    if( SYMBOL_EDIT_FRAME* sf = dynamic_cast<SYMBOL_EDIT_FRAME*>( aFrame ) )
    {
        LIB_SYMBOL* sym = sf->GetCurSymbol();
        if( !sym )
            return "[]";

        for( const SCH_PIN* pin : sym->GetGraphicalPins() )
        {
            if( !pin )
                continue;

            const std::string num = ToUtf8( pin->GetNumber() );
            out.push_back( {
                { "id", ToUtf8( pin->m_Uuid.AsString() ) },
                { "ref", num.empty() ? std::string( "Pin" ) : num },
                { "value", ToUtf8( pin->GetName() ) },
                { "kind", "pin" },
                { "selected", pin->IsSelected() },
            } );
        }

        std::vector<SCH_FIELD*> fields;
        sym->GetFields( fields, false );
        for( SCH_FIELD* fld : fields )
        {
            if( !fld )
                continue;

            out.push_back( {
                { "id", ToUtf8( fld->m_Uuid.AsString() ) },
                { "ref", ToUtf8( fld->GetName() ) },
                { "value", ToUtf8( fld->GetText() ) },
                { "kind", "field" },
                { "selected", fld->IsSelected() },
            } );
        }

        return out.dump();
    }

    if( SCH_EDIT_FRAME* ef = dynamic_cast<SCH_EDIT_FRAME*>( aFrame ) )
    {
        SCH_SCREEN* screen = ef->GetCurrentSheet().LastScreen();
        if( !screen )
            screen = ef->GetScreen();
        if( !screen )
            return "[]";

        const SCH_SHEET_PATH& path = ef->GetCurrentSheet();
        for( SCH_ITEM* item : screen->Items().OfType( SCH_SYMBOL_T ) )
        {
            auto* sym = static_cast<SCH_SYMBOL*>( item );
            out.push_back( {
                { "id", ToUtf8( sym->m_Uuid.AsString() ) },
                { "ref", ToUtf8( sym->GetRef( &path ) ) },
                { "value", ToUtf8( sym->GetValue( false, &path, false ) ) },
                { "kind", "symbol" },
                { "selected", sym->IsSelected() },
            } );
        }
    }

    return out.dump();
}

#endif // KICAD_WEB_ENABLE_SCH

} // namespace kicad_web_tool_params

#endif // KICAD_WEB_TOOL_PARAMS_H
